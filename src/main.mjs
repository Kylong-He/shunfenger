// main.mjs —— 顺风耳 · 飞书智能语音消息助手（红绿灯版 MVP 编排入口）
// 用法示例：
//   node src/main.mjs --source mock                 离线回放演示（无需飞书权限，最稳；带桌面形象）
//   node src/main.mjs --source mock --no-mascot     纯控制台（无桌面形象）
//   node src/main.mjs --source event                实时：机器人所在群 + 发给机器人的单聊
//   node src/main.mjs --source all                  实时事件 + 用户身份轮询补盲
//   node src/main.mjs --source mock --no-tts        只看分类结果不出声（自测）
// 红绿灯语义：🔴RED 立即处理(打断+确认卡片) 🟡YELLOW 待沟通(句间插播) 🟢GREEN 走马灯轮播 ⚫OFF 静默入库
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Speaker } from './tts.mjs';
import { classify, renderUtterance, defaultConfig, LIGHT_CN } from './classify.mjs';
import { Announcer } from './announcer.mjs';
import { Ledger } from './ledger.mjs';
import { Mascot } from './mascot.mjs';
import { notify } from './notify.mjs';
import { startEventSource, startPollSource, startMockSource, loadChatCache, enrich } from './ingest.mjs';
import { startCloudBridge } from './cloud-bridge.mjs';
import { runBacklogScan } from './backlog.mjs';
import { Dismissed } from './dismissed.mjs';
import { Panel } from './panel.mjs';
import { startTrayApp } from './tray-app.mjs';
import { cliInvocation } from './lark.mjs';

const C = { reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m', red: '\x1b[31m', yellow: '\x1b[33m', green: '\x1b[32m', cyan: '\x1b[36m', magenta: '\x1b[35m' };
const TAG = {
  RED: C.red + C.bold + ' 🔴红灯 ' + C.reset,
  YELLOW: C.yellow + ' 🟡黄灯 ' + C.reset,
  GREEN: C.green + ' 🟢绿灯 ' + C.reset,
  OFF: C.dim + ' ⚫熄灯 ' + C.reset,
};

function parseArgs(argv) {
  const a = { source: 'mock', config: 'config.json', tts: true, speed: 1, duration: 0, mock: 'mock/demo.ndjson', quiet: false, mascot: true };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--source') a.source = argv[++i];
    else if (k === '--config') a.config = argv[++i];
    else if (k === '--mock') a.mock = argv[++i];
    else if (k === '--speed') a.speed = Number(argv[++i]) || 1;
    else if (k === '--duration') { const v = argv[++i]; a.duration = /m$/.test(v) ? parseFloat(v) * 60000 : parseFloat(v) * 1000; }
    else if (k === '--no-tts') a.tts = false;
    else if (k === '--no-mascot') a.mascot = false;
    else if (k === '--quiet') a.quiet = true;
    else if (k === '--no-panel') a.panel = false;
    else if (k === '--no-tray') a.tray = false;
    else if (k === '--tray') a.tray = true;
    else if (k === '--no-backlog') a.backlog = false;
    else if (k === '--backlog-hours') a.backlogHours = Number(argv[++i]) || 24;
  }
  return a;
}

function deepMerge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k]))
      ? deepMerge(base[k], v) : v;
  }
  return out;
}

const ts = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour12: false });
const cut = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' '); return s.length > n ? s.slice(0, n) + '…' : s; };

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let userCfg = {};
  try { userCfg = JSON.parse(await readFile(resolve(args.config), 'utf8')); }
  catch (e) { console.log(C.yellow + `配置读取失败(${args.config})，使用内置默认：` + e.message + C.reset); }
  const cfg = deepMerge(defaultConfig(), userCfg);

  const speaker = new Speaker({ ...cfg.tts, engine: args.tts ? (cfg.tts.engine || 'sapi') : 'none' });

  // ---- 桌面助手形象（红绿灯 + 可自定义头像）：仅 Windows，macOS/Linux 自动降级为语音+系统通知 ----
  const mascotSupported = process.platform === 'win32';
  const mascotOn = args.mascot && cfg.mascot?.enabled !== false && mascotSupported;
  if (args.mascot && !mascotSupported) {
    console.log(C.yellow + ' 桌面助手形象仅支持 Windows；当前系统改用「语音播报 + 系统通知 + 控制台红绿灯」。' + C.reset);
  }
  const mascot = mascotOn ? new Mascot(cfg.mascot).start() : null;
  if (mascot) {
    mascot.on('ready', () => console.log(C.green + ' 🖥  桌面助手形象已上线（右下角，可拖动/右键换形象）' + C.reset));
    mascot.on('ack', (o) => onAck(o));
    mascot.on('quit-by-user', () => console.log(C.dim + ' 桌面形象被用户手动退出' + C.reset));
    mascot.on('dblclick', () => { yellowList.length = 0; refreshLight(); console.log(C.dim + ' 双击形象：清空待沟通清单' + C.reset); });
  }

  // ---- 面板状态：各档未处理消息 ----
  const pending = { RED: [], YELLOW: [], GREEN: [], OFF: [] };
  const feed = [];                       // 最近 20 条消息摘要
  let speakingText = '';  const pushFeed = (l, msg) => {
    feed.push({ l, t: new Date(msg.createTime || Date.now()).toLocaleTimeString('zh-CN', { hour12: false }), sender: cut(msg.senderName || '未知', 8), content: cut(msg.content, 46) });
    if (feed.length > 20) feed.shift();
  };

  const announcer = new Announcer({ speaker, cfg, onEvent: (ev, payload) => {
    if (ev === 'barge-in') { speakingText = cut(payload.msg.content, 40); console.log(C.red + C.bold + '  ⚡ 红灯紧急打断当前播报 → ' + cut(payload.msg.content, 40) + C.reset); }
    if (ev === 'digest-start') { speakingText = `走马灯 ${payload.count} 条`; console.log(C.cyan + `  🔁 走马灯播报 ${payload.count} 条：` + cut(payload.text, 90) + C.reset); mascot?.setSpeaking(true); }
    if (ev === 'digest-end') { speakingText = ''; mascot?.setSpeaking(false); }
    if (ev === 'speak-start') { speakingText = cut(payload.msg.content, 40); mascot?.setSpeaking(true); }
    if (ev === 'speak-end') { speakingText = ''; console.log(C.dim + `     ✔ 已播报 [${payload.res.light}] ${cut(payload.msg.content, 44)}` + C.reset); mascot?.setSpeaking(false); }
    if (ev === 'speak-aborted') { speakingText = ''; mascot?.setSpeaking(false); }
    if (ev === 'silenced') console.log(C.dim + `     · 静默入库 [⚫] ${cut(payload.msg.content, 44)}` + C.reset);
  } });

  const ledger = new Ledger({ ...(cfg.ledger || {}), localPath: resolve(cfg.ledger?.localPath || 'data/ledger.ndjson') });
  ledger.start();
  announcer.start();

  // 已清除/已确认/已听完的消息：重启后不再被历史扫描和轮询带回（mock 演示不持久化）
  const dismissed = new Dismissed({ file: resolve('data/dismissed.json'), persist: args.source !== 'mock' && args.source !== 'all-mock' });
  await dismissed.load();

  // ---- 红绿灯状态机 ----
  const redOpen = new Map();      // id -> { msg, res, at }
  const yellowList = [];          // { msg, res, at }
  const greenQueue = [];          // 走马灯轮播缓冲
  let lastLightSent = '';
  let lastMarqueeSent = '';
  const YELLOW_TTL = cfg.mascot?.yellowTtlMs ?? 30 * 60 * 1000;
  const MARQUEE_MS = cfg.mascot?.marqueeMs ?? 9000;

  const yellowActive = () => { const now = Date.now(); while (yellowList.length && now - yellowList[0].at > YELLOW_TTL) yellowList.shift(); return yellowList; };

  function refreshLight() {
    if (!mascot?.alive) return;
    let light = 'OFF', text = '';
    if (redOpen.size) { const r = [...redOpen.values()].pop(); light = 'RED'; text = `🔴 ${r.msg.senderName || ''} ${whereOf(r)}: ${cut(r.msg.content, 46)}`; }
    else if (yellowActive().length) { const y = yellowList[yellowList.length - 1]; light = 'YELLOW'; text = `🟡 待沟通 ${yellowList.length} 条 · ${y.msg.senderName || ''}: ${cut(y.msg.content, 40)}`; }
    else if (greenQueue.length) { light = 'GREEN'; text = `🟢 ${cut(greenQueue[greenQueue.length - 1], 60)}`; }
    if (light !== lastLightSent) { mascot.setLight(light, text, MARQUEE_MS); lastLightSent = light; lastMarqueeSent = text; }
    mascot.setPending(redOpen.size + yellowActive().length);
  }

  // 绿灯走马灯轮播：每 6s 换一条，形成"走马灯"视觉
  setInterval(() => {
    if (!mascot?.alive || greenQueue.length === 0) return;
    const t = greenQueue.shift();
    mascot.marquee('🟢 ' + t);
    lastMarqueeSent = t;
    if (lastLightSent !== 'RED' && lastLightSent !== 'YELLOW') { mascot.setLight('GREEN', '', 0); lastLightSent = 'GREEN'; }
  }, 6000);

  const whereOf = (item) => (item.res.dims.chatType === '单聊' ? '单聊' : cut(item.res.dims.chatName, 12));

  function onAck(o) {
    const rec = redOpen.get(o.id);
    if (!rec) return;
    redOpen.delete(o.id);
    const latencyMs = Date.now() - rec.at;
    ledger.record(rec.msg, rec.res, { action: o.action === 'done' ? '红灯确认·已处理' : '红灯确认·稍后', latencyMs });
    console.log(C.red + C.bold + `  ✅ 红灯闭环：${o.action === 'done' ? '已处理' : '稍后处理'}（响应 ${(latencyMs / 1000).toFixed(0)}s）${cut(rec.msg.content, 40)}` + C.reset);
    if (redOpen.size === 0) mascot?.closeCard();
    // 同步清掉面板队列里的同一条
    const i = pending.RED.findIndex((x) => x.msg.id === rec.msg.id);
    if (i >= 0) pending.RED.splice(i, 1);
    dismissed.add(rec.msg.id);
    refreshLight();
  }

  // ---- 面板动作 ----
  function ackAllRed() {
    const items = pending.RED.splice(0);
    if (!items.length) return 0;
    for (const rec of items) {
      const latencyMs = Date.now() - rec.at;
      if (!rec.msg.__cloud && !rec.msg.__backlog) ledger.record(rec.msg, rec.res, { action: '红灯确认·已处理', latencyMs });
      redOpen.delete(rec.msg.id);
      dismissed.add(rec.msg.id);
      console.log(C.red + C.bold + `  ✅ 面板确认红灯（响应 ${(latencyMs / 1000).toFixed(0)}s）${cut(rec.msg.content, 40)}` + C.reset);
    }
    if (redOpen.size === 0) mascot?.closeCard();
    refreshLight();
    return items.length;
  }

  async function playLevel(level, id) {
    if (!pending[level]?.length) return 0;
    // 正在播报时，红黄以外的播放请求直接忽略，队列不动，避免叠播和丢消息
    if (level !== 'RED' && announcer.busy) return 0;
    // 单条播放：黄灯/绿灯/熄灯听完即移除；红灯只播放不移除（需手动确认）
    if (id) {
      const idx = pending[level].findIndex((x) => x.msg.id === id);
      if (idx < 0) return 0;
      const it = pending[level][idx];
      const r = await announcer.flushManual([it], { digest: false, interrupt: level === 'RED' });
      if (r.busy) return 0;
      if (level !== 'RED') { pending[level].splice(idx, 1); dismissed.add(it.msg.id); }
      return 1;
    }
    if (level === 'RED' || level === 'YELLOW') {
      const items = level === 'RED' ? pending.RED.slice() : pending[level].splice(0);
      const r = await announcer.flushManual(items, { digest: false, interrupt: level === 'RED' });
      if (r.busy && level === 'YELLOW') { for (const it of items.reverse()) pending.YELLOW.unshift(it); return 0; }
      if (r.busy) return 0;
      if (level === 'YELLOW') items.forEach((it) => dismissed.add(it.msg.id));
    } else {
      const items = pending[level].splice(0);
      const r = await announcer.flushManual(items.slice(-10), { digest: true });
      if (r.busy) { for (const it of items.reverse()) pending[level].unshift(it); return 0; }
      items.forEach((it) => dismissed.add(it.msg.id));
    }
    return 1;
  }

  function ackRed(id) {
    if (id) {
      const idx = pending.RED.findIndex((x) => x.msg.id === id);
      if (idx < 0) return 0;
      const rec = pending.RED.splice(idx, 1)[0];
      const latencyMs = Date.now() - rec.at;
      if (!rec.msg.__cloud && !rec.msg.__backlog) ledger.record(rec.msg, rec.res, { action: '红灯确认·已处理', latencyMs });
      redOpen.delete(rec.msg.id);
      dismissed.add(rec.msg.id);
    } else {
      ackAllRed();
    }
    if (redOpen.size === 0) mascot?.closeCard();
    refreshLight();
    return pending.RED.length;
  }

  // ---- 按会话聚合（菜单栏下拉用：一个会话一行，按最高灯色排序）----
  const chatKey = (msg) => msg.chatId || `p2p:${msg.senderName || msg.senderId || 'unknown'}`;
  const chatDisplay = (it) => (it.res?.dims?.chatType === '单聊'
    ? (it.msg.senderName || '单聊')
    : (it.msg.chatName || it.res?.dims?.chatName || it.msg.senderName || '未知会话'));
  const LEVEL_RANK = { RED: 0, YELLOW: 1, GREEN: 2, OFF: 3 };

  function chatGroups() {
    const map = new Map();
    for (const level of ['RED', 'YELLOW', 'GREEN', 'OFF']) {
      for (const it of pending[level]) {
        const key = chatKey(it.msg);
        if (!map.has(key)) {
          map.set(key, { chatId: key, chat: chatDisplay(it), counts: { RED: 0, YELLOW: 0, GREEN: 0, OFF: 0 }, senders: new Set(), preview: '', ts: 0 });
        }
        const g = map.get(key);
        g.counts[level]++;
        if (it.msg.senderName) g.senders.add(it.msg.senderName);
        if (level === 'RED' || !g.preview) g.preview = cut(it.msg.content, 40);
        g.ts = Math.max(g.ts, it.at || 0);
      }
    }
    return [...map.values()].map((g) => ({
      chatId: g.chatId,
      chat: g.chat,
      level: g.counts.RED ? 'RED' : g.counts.YELLOW ? 'YELLOW' : g.counts.GREEN ? 'GREEN' : 'OFF',
      total: g.counts.RED + g.counts.YELLOW + g.counts.GREEN + g.counts.OFF,
      counts: g.counts,
      senders: [...g.senders].slice(0, 3).join('、'),
      preview: g.preview,
    })).sort((a, b) => (LEVEL_RANK[a.level] - LEVEL_RANK[b.level]) || (b.total - a.total));
  }

  async function playChat(key) {
    let played = 0;
    for (const level of ['RED', 'YELLOW', 'GREEN', 'OFF']) {
      const its = pending[level].filter((x) => chatKey(x.msg) === key);
      if (!its.length) continue;
      if (level === 'RED') {
        const r = await announcer.flushManual(its, { digest: false, interrupt: true });
        if (r.busy) continue;
      } else {
        const r = await announcer.flushManual(its, { digest: level !== 'YELLOW' });
        if (r.busy) continue;
        for (const it of its) {
          const i = pending[level].indexOf(it);
          if (i >= 0) pending[level].splice(i, 1);
          dismissed.add(it.msg.id);
        }
      }
      played += its.length;
    }
    return played;
  }

  function ackChat(key) {
    let n = 0;
    for (const it of pending.RED.filter((x) => chatKey(x.msg) === key)) {
      if (!it.msg.__cloud && !it.msg.__backlog) ledger.record(it.msg, it.res, { action: '红灯确认·已处理', latencyMs: Date.now() - it.at });
      redOpen.delete(it.msg.id);
      dismissed.add(it.msg.id);
      n++;
    }
    pending.RED = pending.RED.filter((x) => chatKey(x.msg) !== key);
    if (redOpen.size === 0) mascot?.closeCard();
    refreshLight();
    return n;
  }

  // 一键清除：四档未读全部清空，同时停掉当前播报；记录ID防止重启后同步复原
  function clearAll() {
    const all = [...pending.RED, ...pending.YELLOW, ...pending.GREEN, ...pending.OFF];
    const n = all.length;
    all.forEach((it) => dismissed.add(it.msg.id));
    pending.RED.length = 0; pending.YELLOW.length = 0; pending.GREEN.length = 0; pending.OFF.length = 0;
    redOpen.clear(); yellowList.length = 0; greenQueue.length = 0;
    announcer.cancelAll();
    speakingText = '';
    mascot?.closeCard();
    refreshLight();
    console.log(C.dim + ` 🧹 已清除 ${n} 条未读` + C.reset);
    return n;
  }

  // 按灯色清除：只清指定档（红灯请走确认），停掉正在播的手动批次；记录ID防重启复原
  function clearLevel(level) {
    if (!['YELLOW', 'GREEN', 'OFF'].includes(level)) return 0;
    const items = pending[level].splice(0);
    if (!items.length) return 0;
    items.forEach((it) => dismissed.add(it.msg.id));
    if (level === 'YELLOW') {
      const ids = new Set(items.map((x) => x.msg.id));
      for (let i = yellowList.length - 1; i >= 0; i--) if (ids.has(yellowList[i].msg.id)) yellowList.splice(i, 1);
    }
    if (level === 'GREEN') greenQueue.length = 0;
    // 正在手动播报时，停掉当前语音（不影响自动到达的红黄消息）
    if (announcer.manualActive) announcer.cancelManual();
    refreshLight();
    console.log(C.dim + ` 🧹 已清除 ${LIGHT_CN[level] || level} ${items.length} 条` + C.reset);
    return items.length;
  }

  console.log(C.bold + '\n 顺风耳 · 飞书智能语音消息助手（红绿灯版）\n' + C.reset);
  console.log(C.dim + ` 消息来源: ${args.source} | TTS: ${speaker.engine}/${speaker.voice} | 走马灯间隔: ${(cfg.digest.intervalMs / 1000).toFixed(0)}s | 桌面形象: ${mascotOn ? '开' : '关'} | CLI: ${cliInvocation()}` + C.reset + '\n');

  const cache = { chatNames: {}, senderNames: {} };
  if (args.source !== 'mock' && args.source !== 'cloud') {
    Object.assign(cache, await loadChatCache({ as: 'bot', types: 'group', onLog: (m) => console.log(C.dim + ' ' + m + C.reset) }));
    if (cfg.me?.openIds?.length) console.log(C.dim + ` 已识别"我"：${cfg.me.openIds.join(', ')}` + C.reset);
  }

  const seen = new Set();
  let counters = { RED: 0, YELLOW: 0, GREEN: 0, OFF: 0 };

  const onMessage = async (msg, opts = {}) => {
    if (msg?.__eof) { console.log(C.dim + '\n mock 回放结束，等待播报队列清空…' + C.reset); setTimeout(shutdown, 4000); return; }
    if (!msg?.id || seen.has(msg.id)) return;
    if (dismissed.has(msg.id)) return;   // 已清除/确认/听过的消息，任何同步都不再带回
    seen.add(msg.id);
    const res = opts.resOverride || classify(msg, cfg);
    counters[res.light]++;
    const utterance = renderUtterance(msg, res, cfg);
    const item = { msg, res, utterance };
    const where = whereOf(item);
    const srcTag = opts.fromCloud ? C.magenta + '☁云端 ' + C.reset : '';
    console.log(`${srcTag}${TAG[res.light]} ${C.dim}${ts(msg.createTime)}${C.reset} [${res.dims.senderType}·${where}] ${C.bold}${cut(msg.senderName || '未知', 10)}${C.reset}: ${cut(msg.content, 60)}  ${C.dim}(score ${res.score} · ${LIGHT_CN[res.light]})${C.reset}`);
    if (!args.quiet && res.reasons?.length) console.log(C.dim + `     └ 判定: ${res.reasons.join(' / ')}` + C.reset);

    if (res.light === 'RED') {
      redOpen.set(msg.id, { msg, res, at: Date.now() });
      pending.RED.push({ ...item, at: Date.now() });
      if (!opts.backlog) {
        if (mascot?.alive) {
          mascot.setLight('RED', `🔴 ${msg.senderName || ''} ${where}: ${cut(msg.content, 46)}`, 0);
          mascot.showCard({ id: msg.id, color: 'RED', title: '🔴 红灯 · 需立即处理回复', text: `${msg.senderName || '未知'}（${where}）\n${cut(msg.content, 90)}` });
          lastLightSent = 'RED';
        }
        if (cfg.notify?.enabled === true) notify('顺风耳 · 🔴红灯', `${msg.senderName || ''} ${where}: ${cut(msg.content, 80)}`);
      } else if (mascot?.alive) {
        mascot.setLight('RED', `🔴 ${msg.senderName || ''} ${where}: ${cut(msg.content, 46)}`, 0);
      }
    } else if (res.light === 'YELLOW') {
      yellowList.push({ msg, res, at: Date.now() });
      pending.YELLOW.push(item);
      if (!opts.backlog && mascot?.alive) { mascot.setLight('YELLOW', `🟡 ${msg.senderName || ''} ${where}: ${cut(msg.content, 46)}`, MARQUEE_MS); lastLightSent = 'YELLOW'; }
      if (!opts.backlog && cfg.notify?.enabled === true) notify('顺风耳 · 🟡黄灯', `${msg.senderName || ''} ${where}: ${cut(msg.content, 80)}`);
    } else if (res.light === 'GREEN') {
      greenQueue.push(`${msg.senderName || '同事'}@${where}: ${cut(msg.content, 40)}`);
      if (greenQueue.length > 12) greenQueue.shift();
      pending.GREEN.push(item);
    } else {
      pending.OFF.push(item);
      if (pending.OFF.length > 50) pending.OFF.shift();
    }
    pushFeed(res.light, msg);
    refreshLight();

    // 积压扫描：只预填列表，不立刻逐条播报/落表（扫描结束后统一播报红黄）
    if (!opts.backlog) {
      announcer.push(item);
      // 云端指令已由云端数字员工写入台账，本机不重复落表
      if (!opts.fromCloud) ledger.record(msg, res);
      if (!msg.senderName && args.source !== 'mock' && cfg.enrich !== false) enrich(msg, cache).catch(() => {});
    }
    return res.light;
  };

  // ---- 云端调度指令：云端判级 → 本机发声/举灯 ----
  const onCloudCommand = async (cmd) => {
    const msg = {
      id: 'cloud:' + cmd.recordId,
      senderName: cmd.senderName || '云端值守',
      content: cmd.content || '(无内容)',
      createTime: Date.now(),
      chatType: 'group',
      chatName: cmd.chatName || '',
      isBot: cmd.senderType === '智能体',
      __cloud: true,
    };
    const resOverride = {
      light: cmd.action,
      score: cmd.action === 'RED' ? 120 : 60,
      level: cmd.action === 'RED' ? 'P0' : 'P1',
      reasons: ['云端数字员工值守判定'],
      dims: {
        score: cmd.action === 'RED' ? 120 : 60,
        senderType: cmd.senderType || '未知',
        chatType: '群聊',
        chatName: cmd.chatName || '',
        keywords: '',
        mentionMe: false,
      },
    };
    await onMessage(msg, { fromCloud: true, resOverride });
  };

  let handle = null;
  const handles = [];
  if (args.source === 'mock' || args.source === 'all-mock') {
    handle = await startMockSource({ file: resolve(args.mock), onMessage, speed: args.speed, cache, onError: (e) => console.log(C.red + 'mock err: ' + e + C.reset) });
    handles.push(handle);
  } else if (args.source === 'event') {
    handle = startEventSource({ onMessage, cache, as: 'bot', onError: (e) => console.log(C.dim + ' event: ' + e + C.reset) });
    handles.push(handle);
  } else if (args.source === 'poll') {
    handle = startPollSource({ onMessage, cache, intervalMs: cfg.poll?.intervalMs ?? 45000, firstDelayMs: args.backlog === false || cfg.backlog?.enabled === false ? 0 : 90000, onError: (e) => console.log(C.dim + ' poll: ' + e + C.reset) });
    handles.push(handle);
  } else if (args.source === 'cloud') {
    // 纯云端调度模式：只执行云端数字员工下发的红绿灯指令
  } else if (args.source === 'all') {
    const h1 = startEventSource({ onMessage, cache, as: 'bot', onError: (e) => console.log(C.dim + ' event: ' + e + C.reset) });
    const h2 = startPollSource({ onMessage, cache, intervalMs: cfg.poll?.intervalMs ?? 45000, firstDelayMs: args.backlog === false || cfg.backlog?.enabled === false ? 0 : 90000, onError: (e) => console.log(C.dim + ' poll: ' + e + C.reset) });
    handles.push(h1, h2);
  } else {
    console.log(C.red + `未知 --source: ${args.source}（可选 mock|event|poll|cloud|all）` + C.reset); process.exit(2);
  }

  // 云端调度桥接：cloud 模式必启；all 模式且未显式关闭时叠加
  let cloudHandle = null;
  if (args.source === 'cloud' || args.source === 'all') {
    cloudHandle = await startCloudBridge({
      cfg,
      onCommand: onCloudCommand,
      onLog: (m) => console.log(C.magenta + ' ☁云端 ' + C.dim + m + C.reset),
      onError: (e) => console.log(C.dim + ' cloud: ' + e + C.reset),
    });
    if (cloudHandle) handles.push(cloudHandle);
  }

  handle = {
    kill() { for (const h of handles) { try { h.kill?.(); } catch {} } },
    invocation: handles.map((h) => h.invocation).filter(Boolean).join(' + ') || args.source,
  };
  console.log(C.green + ' ✔ 已启动，来源: ' + handle.invocation + C.reset + '\n');

  // ---- 本地面板：四档计数 + 点击播报（替代弹窗）----
  let panel = null;
  const panelPort = cfg.panel?.port ?? 7788;
  if (args.panel !== false && cfg.panel?.enabled !== false) {
    panel = new Panel({
      port: panelPort,
      host: cfg.panel?.host ?? '127.0.0.1',
      openBrowser: false, // 默认走菜单栏图标；浏览器大面板从图标菜单进入
      getState: () => ({
        counts: { RED: pending.RED.length, YELLOW: pending.YELLOW.length, GREEN: pending.GREEN.length, OFF: pending.OFF.length },
        chats: chatGroups(),
        speaking: speakingText,
        paused: announcer.paused,
        feed: feed.slice(-20),
      }),
      onAction: async (action, level, extra = {}) => {
        if (action === 'pause') return { paused: announcer.setPaused(true) };
        if (action === 'resume') return { paused: announcer.setPaused(false) };
        if (action === 'toggle-pause') return { paused: announcer.setPaused(!announcer.paused) };
        if (action === 'clear') return { cleared: clearAll() };
        if (action === 'clear-level') return { cleared: clearLevel(String(level || '').toUpperCase()) };
        if (announcer.paused && (action === 'play' || action === 'play-one' || action === 'play-chat')) return { played: 0, paused: true };
        if (action === 'play-chat' && extra.chatId) return { played: await playChat(extra.chatId) };
        if (action === 'ack-chat' && extra.chatId) return { cleared: ackChat(extra.chatId) };
        if (action === 'ack' && level === 'RED') { ackRed(extra.id || null); return { remaining: pending.RED.length }; }
        if (action === 'play-one' && pending[level]) return { played: await playLevel(level, extra.id || null) };
        if (action === 'play' && pending[level]) { const n = await playLevel(level, extra.id || null); return { played: n }; }
        if (action === 'open-panel') { panel._open(`http://127.0.0.1:${panelPort}/`); return { opened: true }; }
        return { ok: false };
      },
      onShutdown: () => { console.log(C.dim + ' 收到退出指令，正在关闭…' + C.reset); setTimeout(() => shutdown(), 200); },
    });
    try {
      const url = await panel.start();
      console.log(C.cyan + ' 🖥  本地服务已启动：' + url + C.reset + '\n');
    } catch (e) {
      console.log(C.yellow + ' 本地服务启动失败（端口可能被占用）：' + e.message + C.reset);
      panel = null;
    }
  }

  // ---- 菜单栏图标（Electron）：主交互；不可用时退化到浏览器面板 ----
  let trayHandle = null;
  if (args.tray !== false && cfg.tray?.enabled !== false && panel) {
    trayHandle = startTrayApp({
      port: panelPort,
      onLog: (m) => console.log(C.dim + ' tray: ' + m + C.reset),
      onError: (m) => console.log(C.yellow + ' tray: ' + m + C.reset),
    });
    if (trayHandle.available) {
      console.log(C.green + ' ✔ 菜单栏图标已启动（点击图标查看消息中心）' + C.reset);
    } else if (cfg.panel?.openBrowser !== false) {
      panel._open(`http://127.0.0.1:${panelPort}/`);
    }
  } else if (cfg.panel?.openBrowser === true || args.tray === false) {
    panel._open(`http://127.0.0.1:${panelPort}/`);
  }

  // ---- 启动积压扫描：本人身份拉取最近 N 小时消息，预填菜单栏列表 ----
  const backlogEnabled = args.backlog !== false && cfg.backlog?.enabled !== false
    && ['all', 'poll', 'event'].includes(args.source);
  if (backlogEnabled) {
    const windowHours = args.backlogHours || cfg.backlog?.windowHours || 24;
    const perChat = cfg.backlog?.perChat || 20;
    const maxChats = cfg.backlog?.maxChats || 50;
    (async () => {
      console.log(C.cyan + ` 🔎 正在扫描最近 ${windowHours} 小时的历史消息（首次需几秒到一分钟）…` + C.reset);
      const r = await runBacklogScan({
        windowHours, perChat, maxChats, includeP2p: true, cache,
        onMessage,
        onLog: (m) => console.log(C.cyan + ' 🔎 ' + m + C.reset),
        onError: (m) => console.log(C.yellow + ' 🔎 ' + m + C.reset),
      });
      if (!r || r.error) return;
      // 扫描结束后统一播报：红灯逐条打断念，黄灯合并成一段
      const redItems = pending.RED.filter((x) => x.msg.__backlog);
      const yellowItems = pending.YELLOW.filter((x) => x.msg.__backlog);
      if (redItems.length) {
        await announcer.flushManual(redItems.slice(0, 5), { digest: false, interrupt: true });
      }
      if (yellowItems.length) {
        await announcer.flushManual(yellowItems.slice(-8), { digest: true });
      }
    })().catch((e) => console.log(C.yellow + ' 🔎 启动扫描异常：' + e.message + C.reset));
  }

  async function shutdown() {
    console.log(C.bold + '\n 本次运行统计（红绿灯）' + C.reset);
    console.log(`  🔴红灯 ${counters.RED} | 🟡黄灯 ${counters.YELLOW} | 🟢绿灯 ${counters.GREEN} | ⚫熄灯 ${counters.OFF}`);
    console.log(`  实际播报 ${announcer.stats.spoken} 次 | 走马灯批次 ${announcer.stats.digests} | 红灯打断 ${announcer.stats.interrupted} | 免打扰 ${announcer.stats.silenced}`);
    console.log(`  台账落库 本地 ${ledger.localPath}${ledger.remote ? ' + 多维表格(成功 ' + ledger.stats.written + ' / 失败 ' + ledger.stats.failed + ')' : '（未配 base-token，仅本地）'}`);
    try { handle?.kill?.(); } catch {}
    try { trayHandle?.kill?.(); } catch {}
    announcer.stop();
    await ledger.stop();
    await dismissed.flush().catch(() => {});
    await panel?.stop().catch(() => {});
    mascot?.quit();
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (args.duration) setTimeout(shutdown, args.duration);
}

main().catch((e) => { console.error(e); process.exit(1); });
