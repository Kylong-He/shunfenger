// ingest.mjs —— 三个消息来源：event(实时/bot) · poll(补盲/user) · mock(离线演示)
// 统一归一化成 NormalizedMessage，下游分类器只认这一种结构
import { larkConsume, larkJson, larkRun } from './lark.mjs';
import { readFile } from 'node:fs/promises';

const TYPE_PLACEHOLDER = { image: '[图片]', file: '[文件]', audio: '[语音]', media: '[视频]', video: '[视频]', sticker: '[表情]' };

// { id, chatId, chatType, chatName, content, msgType, senderId, senderName, senderType, mentions, createTime, source }
export function normalizeEvent(ev, cache = {}, source = 'event') {
  const e = ev?.event && typeof ev.event === 'object' ? ev.event : ev;
  const mentions = Array.isArray(e.mentions) ? e.mentions.map((m) => ({ id: m.id, name: m.name })) : [];
  const chatId = e.chat_id || e.chatId;
  const msgType = e.message_type || e.msg_type || 'text';
  let content = typeof e.content === 'string' ? e.content : JSON.stringify(e.content ?? '');
  if (!content.trim() && TYPE_PLACEHOLDER[msgType]) content = TYPE_PLACEHOLDER[msgType];
  const rawTime = Number(e.create_time ?? e.timestamp);
  return {
    id: e.message_id || e.id,
    chatId,
    chatType: e.chat_type || (chatId ? 'group' : 'p2p'),
    chatName: cache.chatNames?.[chatId] || cache.chatNames?.[e.chat_id] || '',
    content,
    msgType,
    senderId: e.sender_id || e.sender?.id || '',
    senderName: e.sender?.name || e.sender_name || cache.senderNames?.[e.sender_id] || '',
    senderType: e.sender?.is_agent ? 'bot' : (e.sender_type || 'user'),
    mentions,
    createTime: Number.isFinite(rawTime) && rawTime > 0 ? rawTime : Date.now(),
    source,
  };
}

// 会话名缓存：启动时拉一次机器人/用户所在会话列表，之后每 N 分钟刷新
export async function loadChatCache({ as = 'bot', types = 'group', excludeMuted = false, onLog = () => {} } = {}) {
  const args = ['im', '+chat-list', '--sort', 'active_time', '--page-all', '--page-limit', '5', '--page-size', '100', '--format', 'json'];
  if (types) args.push('--types', types);
  if (excludeMuted && as === 'user') args.push('--exclude-muted');
  const r = await larkJson(args, { as, timeoutMs: 90000 });
  const chatNames = {};
  if (r.ok) {
    const items = r.data?.data?.chats || r.data?.chats || r.data?.data?.items || r.data?.items || (Array.isArray(r.data?.data) ? r.data.data : []);
    for (const c of items) {
      const id = c.chat_id || c.id;
      if (id) chatNames[id] = c.name || c.chat_name || '';
    }
    onLog(`会话缓存已加载：${Object.keys(chatNames).length} 个会话`);
  } else {
    onLog(`会话缓存加载失败（不影响运行，群名将退化为 chat_id）：${r.error}`);
  }
  return { chatNames, senderNames: {} };
}

// 名称补齐：用 +messages-mget 批量取（CLI 会自动格式化 sender name），失败就静默降级
export async function enrich(msg, cache, { as = 'bot' } = {}) {
  if (!msg?.id || msg.senderName) return msg;
  const r = await larkJson(['im', '+messages-mget', '--message-ids', msg.id, '--format', 'json'], { as, timeoutMs: 45000 });
  if (!r.ok) return msg;
  const items = r.data?.data?.items || r.data?.items || [];
  const it = items[0];
  if (!it) return msg;
  const name = it.sender?.name || it.sender_name || it.sender?.id?.name;
  if (name) { msg.senderName = name; cache.senderNames[msg.senderId] = name; }
  const cn = it.chat?.name || it.chat_name;
  if (cn) { msg.chatName = cn; cache.chatNames[msg.chatId] = cn; }
  return msg;
}

// 通道 A：实时事件流（bot 身份）—— 覆盖"机器人所在群 + 发给机器人的单聊"
export function startEventSource({ onMessage, onError = () => {}, as = 'bot', cache = {} }) {
  const handle = larkConsume('im.message.receive_v1', (ev) => {
    try { onMessage(normalizeEvent(ev, cache, 'event')); }
    catch (e) { onError('normalize: ' + e.message); }
  }, { as, onError });
  return handle;
}

// 通道 B：用户身份轮询补盲 —— 覆盖"人和人之间的单聊/未拉机器人的群"
// 用 --start 增量拉取，按 message_id 去重；--exclude-muted 尊重用户自己的免打扰设置
export function startPollSource({ onMessage, onError = () => {}, intervalMs = 45000, maxChats = 12, lookbackMs = 5 * 60000, firstDelayMs = 0, cache = {} }) {
  const seen = new Set();
  let cursor = Date.now() - lookbackMs;
  let timer = null;
  let busy = false;

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const list = await larkJson(['im', '+chat-list', '--types', 'p2p,group', '--exclude-muted', '--sort', 'active_time', '--page-size', String(maxChats), '--format', 'json'], { as: 'user', timeoutMs: 60000 });
      if (!list.ok) { onError('poll chat-list: ' + list.error); return; }
      const chats = list.data?.data?.chats || list.data?.chats || list.data?.data?.items || list.data?.items || [];
      const startIso = new Date(cursor).toISOString();
      for (const c of chats.slice(0, maxChats)) {
        const chatId = c.chat_id || c.id;
        if (!chatId) continue;
        if (c.name) cache.chatNames[chatId] = c.name;
        const r = await larkJson(['im', '+chat-messages-list', '--chat-id', chatId, '--start', startIso, '--order', 'asc', '--page-size', '20', '--no-reactions', '--format', 'json'], { as: 'user', timeoutMs: 45000 });
        if (!r.ok) continue;
        const items = r.data?.data?.messages || r.data?.messages || r.data?.data?.items || r.data?.items || [];
        for (const m of items) {
          const mid = m.message_id || m.id;
          if (!mid || seen.has(mid)) continue;
          seen.add(mid);
          onMessage(normalizeEvent(m, cache, 'poll'));
        }
      }
      cursor = Date.now() - 1000;
      if (seen.size > 20000) seen.clear();
    } catch (e) {
      onError('poll: ' + e.message);
    } finally { busy = false; }
  }

  timer = setInterval(tick, intervalMs);
  if (firstDelayMs > 0) setTimeout(() => tick(), firstDelayMs); else tick();
  return { kill() { if (timer) clearInterval(timer); }, invocation: 'lark-cli im +chat-list / +chat-messages-list (poll)' };
}

// 通道 C：mock 回放 —— 无需飞书权限即可完整演示（初赛/决赛兜底，也是自动化测试入口）
// fixture 每行一个 JSON：{ delayMs, ...event 字段 }
export async function startMockSource({ file, onMessage, onError = () => {}, speed = 1, cache = {} }) {
  const raw = await readFile(file, 'utf8');
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  (async () => {
    for (const line of lines) {
      let ev;
      try { ev = JSON.parse(line); } catch (e) { onError('mock parse: ' + e.message); continue; }
      const delay = Math.max(0, Math.round((ev.delayMs ?? 800) / speed));
      delete ev.delayMs;
      await new Promise((r) => setTimeout(r, delay));
      onMessage(normalizeEvent(ev, cache, ev.__source || 'mock'));
    }
    onMessage({ __eof: true });
  })().catch((e) => onError('mock: ' + e.message));
  return { kill() {}, invocation: 'mock:' + file };
}

export { larkRun };
