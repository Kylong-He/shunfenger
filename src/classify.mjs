// classify.mjs —— 多维消息分类器（规则引擎：零依赖、零延迟、可解释；LLM 为可选增强）
// 语义层：红绿灯四态（用户心智模型）
//   RED    红灯 = 需要我立即处理/回复      ← 原 P0：语音紧急打断 + 桌面红灯急促闪烁 + 确认卡片
//   YELLOW 黄灯 = 需要我进一步沟通        ← 原 P1：句间插播 + 黄灯慢闪 + 待沟通清单
//   GREEN  绿灯 = 可选择走马灯播报的不重要信息 ← 原 P2：批量轮播 + 绿灯呼吸
//   OFF    熄灯 = 静默入库（智能体轰炸/水群）  ← 原 P3：只记台账不打扰
// 打分模型（v2 已按真实飞书消息流校准）：
//   RED 只留给"真紧急"：命中红灯词，或 VIP/单聊+@我+期限词叠加到 95 分以上
//   YELLOW 重要但不打断：@我、领导单聊、告警群 floor
//   GREEN 走马灯轮播：正常同事发言
//   OFF 静默入库：智能体推送、表情、"收到/666"、摸鱼群
export const LIGHTS = ['RED', 'YELLOW', 'GREEN', 'OFF'];
export const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];           // 兼容旧配置/旧台账
export const P2L = { P0: 'RED', P1: 'YELLOW', P2: 'GREEN', P3: 'OFF' };
export const L2P = { RED: 'P0', YELLOW: 'P1', GREEN: 'P2', OFF: 'P3' };
export const LIGHT_CN = { RED: '红灯·立即处理', YELLOW: '黄灯·待沟通', GREEN: '绿灯·走马灯', OFF: '熄灯·已静默' };

// 配置里 floor/cap 既允许写 P0-P3 也允许写 RED/YELLOW/GREEN/OFF，统一归一化
export const normLight = (v) => (LIGHTS.includes(v) ? v : P2L[v] || null);
export const normPriority = (v) => (PRIORITIES.includes(v) ? v : L2P[v] || null);

const DEFAULT_RULES = {
  red: ['线上故障', '生产事故', 'p0', '宕机', '瘫痪', '立即', '立刻', '马上处理', '紧急', '车辆离线', '批量掉线', '安全事件', '数据泄露', '客户投诉升级'],
  yellow: ['今天', '今晚', '下班前', '发布', '上线', '投产', '评审', '联调', '客户', '甲方', '截止', 'ddl', '版本', '需求确认', '会议', '验证一下', '帮忙看下', '排查'],
  noise: ['收到', '好的', '哈哈哈', '点赞', '[表情]', '生日快乐', '红包', '拼单', '外卖', '下午茶', '抽奖', '求赞', '投票一下', '已阅', '+1', '666'],
};

export function defaultConfig() {
  return {
    me: { openIds: [], names: [] },
    keywords: { ...DEFAULT_RULES },
    sender: {
      vipOpenIds: [],
      vipNames: [],
      vipBonus: 15,        // 领导 / 关键客户对接人
      botPenalty: -12,     // 智能体消息默认降噪
      userBonus: 10,       // 真人加权
      p2pBonus: 18,        // 单聊加权
      mentionMeBonus: 26,  // @我 加权
    },
    thresholds: { RED: 102, YELLOW: 42, GREEN: 8 },
    chats: {},   // { "oc_xxx": { name, floor:"YELLOW", cap:"OFF", muteBots:true, weight:10 } }
    groups: [],  // [{ match:"告警", floor:"YELLOW" }, { match:"摸鱼", cap:"OFF" }]
    tts: {
      engine: 'sapi', voice: 'Microsoft Huihui Desktop', rate: 2, volume: 100, maxChars: 300,
      templates: {
        RED: '紧急消息插入。{senderName}{where}说，{content}',
        YELLOW: '黄灯消息，需要沟通。{senderName}{where}说，{content}',
        GREEN: '{senderName}{where}说，{content}',
        digestHead: '走马灯播报，本轮 {n} 条。',
        digestItem: '第 {idx} 条，{senderName}在{where}说，{content}。',
        digestTail: '本轮播报完毕。',
      },
    },
    digest: { intervalMs: 20000, maxItems: 5, contentMaxChars: 50 },
    mascot: {
      enabled: true,
      avatar: { path: '', size: 120 },
      pod: true, showMarquee: true,
      position: { x: -1, y: -1 },
      marqueeMs: 9000,          // 单条消息在字幕条停留时长
      cardTimeoutMs: 0,         // 0=红灯卡片一直等到人工确认或下一条红灯
    },
    llm: { enabled: false, baseUrl: '', apiKey: '', model: '', timeoutMs: 6000 },
  };
}

const has = (arr, v) => Array.isArray(arr) && arr.includes(v);
const lower = (s) => String(s ?? '').toLowerCase();
const hitKeyword = (text, words) => (words || []).find((w) => lower(text).includes(lower(w))) || null;

// 会话级策略：先按 chat_id 精确匹配，再按会话名关键字模糊匹配
function chatPolicy(cfg, msg) {
  const byId = cfg.chats?.[msg.chatId];
  if (byId) return { policy: byId, name: byId.name || msg.chatName || msg.chatId };
  const name = msg.chatName || '';
  const g = (cfg.groups || []).find((x) => x.match && name.includes(x.match));
  return { policy: g || {}, name: name || msg.chatId || '未知会话' };
}

export function classify(msg, cfg) {
  const c = { ...defaultConfig(), ...cfg };
  const text = msg.content || '';
  const { policy, name } = chatPolicy(c, msg);
  const isP2P = msg.chatType === 'p2p';
  const isBot = msg.senderType === 'bot';
  const mentionsMe = (msg.mentions || []).some((m) => has(c.me?.openIds, m.id) || (m.name && has(c.me?.names, m.name)));
  const isVip = has(c.sender.vipOpenIds, msg.senderId) || has(c.sender.vipNames, msg.senderName);

  // 关键词表兼容旧键名 p0/p1
  const kwRed = hitKeyword(text, c.keywords.red || c.keywords.p0);
  const kwYellow = hitKeyword(text, c.keywords.yellow || c.keywords.p1);
  const kwNoise = hitKeyword(text, c.keywords.noise);

  let score = 0;
  const reasons = [];
  const add = (n, why) => { score += n; if (n && why) reasons.push(`${n > 0 ? '+' : ''}${n} ${why}`); };

  add(isP2P ? c.sender.p2pBonus : 0, isP2P ? '单聊' : '');
  add(isBot ? c.sender.botPenalty : c.sender.userBonus, isBot ? '智能体' : '真人');
  add(mentionsMe ? c.sender.mentionMeBonus : 0, mentionsMe ? '@我' : '');
  add(isVip ? (c.sender.vipBonus ?? 15) : 0, isVip ? 'VIP' : '');
  if (kwRed) add(80, `命中红灯词「${kwRed}」`);
  else if (kwYellow) add(22, `命中黄灯词「${kwYellow}」`);
  if (kwNoise) add(-55, `命中噪音词「${kwNoise}」`);
  if (policy.weight) add(policy.weight, '会话权重');
  if (policy.muteBots && isBot) add(-40, '该会话智能体降噪');
  if (!isP2P && !mentionsMe && !kwRed && !kwYellow) add(-6, '群内未@我');
  if (text.length <= 4) add(-8, '极短消息');
  if (text.length > 20) add(8, '信息量足');

  const th = c.thresholds || {};
  const tRed = th.RED ?? th.P0 ?? 102;
  const tYellow = th.YELLOW ?? th.P1 ?? 42;
  const tGreen = th.GREEN ?? th.P2 ?? 8;
  let light = score >= tRed ? 'RED' : score >= tYellow ? 'YELLOW' : score >= tGreen ? 'GREEN' : 'OFF';

  // 会话级 floor / cap 兜底（例如"前装平台告警值班群"最低也是黄灯）
  const floor = normLight(policy.floor);
  const cap = normLight(policy.cap);
  if (floor && LIGHTS.indexOf(light) > LIGHTS.indexOf(floor)) { light = floor; reasons.push(`floor→${floor}`); }
  if (cap && LIGHTS.indexOf(light) < LIGHTS.indexOf(cap)) { light = cap; reasons.push(`cap→${cap}`); }

  return {
    light, priority: L2P[light], score: Math.round(score), reasons,
    dims: {
      chatType: isP2P ? '单聊' : '群聊',
      senderType: isBot ? '智能体' : '真人',
      mentionsMe, isVip,
      chatName: name,
      keyword: kwRed || kwYellow || kwNoise || null,
    },
  };
}

export function renderUtterance(msg, res, cfg) {
  const t = { ...defaultConfig().tts.templates, ...(cfg?.tts?.templates || {}) };
  const where = msg.chatType === 'p2p' ? '单聊' : `在${res.dims.chatName}`;
  const tpl = t[res.light] || t[L2P[res.light]] || t.YELLOW;
  return tpl
    .replaceAll('{senderName}', msg.senderName || (msg.senderType === 'bot' ? '智能体' : '同事'))
    .replaceAll('{where}', where)
    .replaceAll('{content}', msg.content || '');
}

export function renderDigest(items, cfg) {
  const t = { ...defaultConfig().tts.templates, ...(cfg?.tts?.templates || {}) };
  const max = cfg?.digest?.contentMaxChars ?? 50;
  const lines = items.map((it, i) => {
    const where = it.msg.chatType === 'p2p' ? '单聊' : it.res.dims.chatName;
    const content = String(it.msg.content || '').replace(/\s+/g, ' ').slice(0, max);
    return (t.digestItem || '')
      .replaceAll('{idx}', String(i + 1))
      .replaceAll('{senderName}', it.msg.senderName || '同事')
      .replaceAll('{where}', where)
      .replaceAll('{content}', content);
  });
  return [
    (t.digestHead || '').replaceAll('{n}', String(items.length)),
    ...lines,
    t.digestTail || '',
  ].filter(Boolean).join('');
}
