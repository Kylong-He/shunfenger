// backlog.mjs —— 启动积压扫描
// 以本人身份（lark-cli auth login 后）拉取最近 N 小时各会话消息，
// 交主流程按红绿灯分类，预填菜单栏"智能未读"列表。
// 说明：飞书不向第三方开放真实"未读数/未读边界"，这里口径是"最近一段时间的消息"。
import { larkJson } from './lark.mjs';
import { normalizeEvent } from './ingest.mjs';

function pickList(r, key) {
  // larkJson 的 data 是完整 JSON：真实 CLI 包一层 {data:{...}}
  return r.data?.data?.[key] || r.data?.[key] || r.data?.data?.items || r.data?.items || (Array.isArray(r.data?.data) ? r.data.data : []);
}

export async function runBacklogScan({
  as = 'user',
  windowHours = 24,
  perChat = 20,
  maxChats = 50,
  includeP2p = true,
  cache = {},
  onMessage,
  onLog = () => {},
  onError = () => {},
} = {}) {
  const startedAt = Date.now();
  const startIso = new Date(startedAt - windowHours * 3600_000).toISOString();

  const list = await larkJson(
    ['im', '+chat-list', '--types', includeP2p ? 'p2p,group' : 'group',
      '--sort', 'active_time', '--page-all', '--page-limit', '3', '--page-size', '100', '--format', 'json'],
    { as, timeoutMs: 90000 },
  );
  if (!list.ok) {
    onError(`启动扫描失败（${String(list.error).slice(0, 160)}）。若提示未登录，请先执行 lark-cli auth login 扫码。`);
    return { chats: 0, messages: 0, error: list.error };
  }

  const chats = pickList(list, 'chats');
  let nChats = 0;
  let nMsg = 0;
  const byLevel = { RED: 0, YELLOW: 0, GREEN: 0, OFF: 0 };

  for (const c of chats.slice(0, maxChats)) {
    const chatId = c.chat_id || c.id;
    if (!chatId) continue;
    if (c.name) cache.chatNames[chatId] = c.name;

    const r = await larkJson(
      ['im', '+chat-messages-list', '--chat-id', chatId, '--start', startIso,
        '--order', 'asc', '--page-size', String(Math.min(perChat, 50)), '--no-reactions', '--format', 'json'],
      { as, timeoutMs: 45000 },
    );
    if (!r.ok) continue;
    const items = pickList(r, 'messages');
    if (!items.length) continue;
    nChats++;

    for (const m of items) {
      if (m.deleted) continue;
      const mt = m.msg_type || m.message_type || 'text';
      if (mt === 'system') continue;
      const PLACEHOLDER = { image: '[图片]', file: '[文件]', audio: '[语音]', media: '[视频]', video: '[视频]', sticker: '[表情]' };
      const content = String(m.content ?? '').trim() || PLACEHOLDER[mt] || '';
      if (!content) continue;
      const chatType = m.chat_type === 'p2p' ? 'p2p' : 'group';
      const senderType = m.sender?.is_agent ? 'bot' : (m.sender?.sender_type === 'bot' ? 'bot' : 'user');
      const ev = {
        message_id: m.message_id || m.id,
        chat_id: m.chat_id || chatId,
        chat_type: chatType,
        sender_type: senderType,
        sender_id: m.sender?.id || '',
        sender: { id: m.sender?.id || '', name: m.sender?.name || (chatType === 'p2p' ? (c.name || '') : '') },
        message_type: 'text',
        content,
        // CLI 的 create_time 是本地格式化字符串，积压消息不依赖时间戳，统一用扫描时刻
        create_time: startedAt,
      };
      const msg = normalizeEvent(ev, cache, 'backlog');
      msg.__backlog = true;
      const level = await onMessage(msg, { backlog: true });
      if (level && byLevel[level] !== undefined) byLevel[level]++;
      nMsg++;
    }
  }

  onLog(`启动积压扫描完成：最近 ${windowHours} 小时，${nChats} 个会话共 ${nMsg} 条文字消息（红 ${byLevel.RED} / 黄 ${byLevel.YELLOW} / 绿 ${byLevel.GREEN} / 熄 ${byLevel.OFF}）`);
  return { chats: nChats, messages: nMsg, byLevel };
}
