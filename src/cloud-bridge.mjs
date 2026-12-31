// cloud-bridge.mjs —— 云端调度桥接
// 作用：云端数字员工（k-何开浪）在群消息事件里完成紧急判断后，把指令写入多维表格台账；
//       本机程序每 8 秒轮询一次该表，发现新的「云端加急 / 云端提醒」记录即本地发声、举灯。
// 调度权在云端，本机只做"嘴巴和红绿灯"。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { larkJson } from './lark.mjs';

const CLOUD_ACTIONS = ['云端加急', '云端提醒'];

// 轮询返回的列顺序（与下方 fields 严格对应）
const FIELDS = ['处理动作', '优先级', '真人或智能体', '会话名', '发送人', '内容摘要', '时间'];

export async function startCloudBridge({ cfg, onCommand, onLog = () => {}, onError = () => {} }) {
  const baseToken = cfg.ledger?.baseToken;
  const tableId = cfg.ledger?.tableId;
  const as = cfg.cloud?.as || 'user';
  const intervalMs = cfg.cloud?.intervalMs ?? 8000;
  const stateFile = cfg.cloud?.statePath || 'data/cloud-seen.json';

  if (!baseToken || !tableId) {
    onError('云端桥接缺少 ledger.baseToken / tableId，桥接未启动');
    return { kill() {}, invocation: 'cloud(disabled)' };
  }

  let seen = new Set();
  let primed = false;
  try {
    const raw = JSON.parse(await readFile(stateFile, 'utf8'));
    if (Array.isArray(raw.seen)) seen = new Set(raw.seen);
    primed = raw.primed === true || seen.size > 0; // 有基线标志或历史游标即增量模式
  } catch { /* 首次运行 */ }

  const persist = async () => {
    try {
      await mkdir(dirname(stateFile), { recursive: true });
      // 只保留最近 500 个 id，避免文件无限增长
      await writeFile(stateFile, JSON.stringify({ primed: true, seen: [...seen].slice(-500) }), 'utf8');
    } catch { /* 游标保存失败不影响主流程 */ }
  };

  const cellText = (v) => {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : (x?.text ?? x?.name ?? ''))).join('');
    if (typeof v === 'object') return v.text ?? v.name ?? '';
    return String(v);
  };

  async function tick() {
    const args = [
      'base', '+record-list',
      '--base-token', baseToken,
      '--table-id', tableId,
      '--as', as,
      '--format', 'json',
      '--limit', '50',
      ...FIELDS.flatMap((f) => ['--field-id', f]),
      '--filter-json', JSON.stringify({ logic: 'and', conditions: [['处理动作', 'intersects', CLOUD_ACTIONS]] }),
    ];
    const r = await larkJson(args, { timeoutMs: 30000 });
    if (!r.ok) { onError('cloud query: ' + (r.error || 'failed')); return; }
    // CLI 信封为 {ok,data:{ok,data:{ data:矩阵, record_id_list }}}，兼容两种层级
    const payload = r.data?.data?.data ? r.data.data : (r.data?.data ? r.data : {});
    const matrix = payload.data || [];
    const ids = payload.record_id_list || [];
    const fresh = [];
    ids.forEach((rid, i) => { if (!seen.has(rid)) fresh.push({ rid, row: matrix[i] || [] }); });
    fresh.forEach(({ rid }) => seen.add(rid));

    // 首次运行：现有云端指令只建基线，不补播（避免开机被历史消息轰炸）
    if (!primed) {
      primed = true;
      await persist();
      if (fresh.length) onLog(`云端桥接已上线，${fresh.length} 条历史指令不补播`);
      return;
    }
    if (!fresh.length) return;

    for (const { rid, row } of fresh) {
      const get = (name) => cellText(row[FIELDS.indexOf(name)]);
      const actionName = get('处理动作');
      const cmd = {
        recordId: rid,
        action: actionName === '云端加急' ? 'RED' : 'YELLOW',
        priority: get('优先级'),
        senderType: get('真人或智能体'),
        chatName: get('会话名'),
        senderName: get('发送人'),
        content: get('内容摘要'),
        timeText: get('时间'),
      };
      onLog(`收到云端指令 [${actionName}] ${cmd.senderName}@${cmd.chatName}: ${cmd.content.slice(0, 30)}`);
      try { await onCommand(cmd); } catch (e) { onError('onCommand: ' + e.message); }
    }
    await persist();
  }

  await tick();
  const timer = setInterval(() => { tick().catch((e) => onError(e.message)); }, intervalMs);
  return {
    kill() { clearInterval(timer); },
    invocation: `cloud-bridge(${baseToken.slice(0, 8)}…/${tableId}, every ${intervalMs / 1000}s)`,
  };
}
