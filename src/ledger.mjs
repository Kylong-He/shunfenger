// ledger.mjs —— 多维表格台账（飞书元素②）
// 每条被处理的消息落一行：优先级/维度/是否播报/评分理由；未配 base-token 时自动降级为本地 NDJSON
// 用途：① 大赛材料的"前后对比"数据源 ② 复盘"今天哪些重要消息被我漏了"
import { appendFile } from 'node:fs/promises';
import { larkRun } from './lark.mjs';

// 灯色 → 多维表格单选选项（与台账表选项名保持一致）
const LIGHT_OPTION = { RED: '🔴红灯', YELLOW: '🟡黄灯', GREEN: '🟢绿灯', OFF: '⚫熄灯' };

export class Ledger {
  constructor({ baseToken = '', tableId = '', as = 'user', localPath = 'data/ledger.ndjson', enabled = true, flushEvery = 10, flushMs = 20000 }) {
    this.baseToken = baseToken; this.tableId = tableId; this.as = as;
    this.localPath = localPath; this.enabled = enabled;
    this.buf = []; this.flushEvery = flushEvery; this.flushMs = flushMs;
    this.timer = null; this.stats = { written: 0, failed: 0 };
  }

  get remote() { return !!(this.baseToken && this.tableId); }

  start() { this.timer = setInterval(() => this.flush().catch(() => {}), this.flushMs); }
  stop() { if (this.timer) clearInterval(this.timer); return this.flush().catch(() => {}); }

  record(msg, res, meta = {}) {
    if (!this.enabled) return;
    const row = {
      '时间': new Date(msg.createTime || Date.now()).toLocaleString('zh-CN', { hour12: false }),
      '红绿灯': LIGHT_OPTION[res.light] || res.light || '',
      '优先级': res.priority,
      '评分': res.score,
      '真人或智能体': res.dims.senderType,
      '单聊或群聊': res.dims.chatType,
      '会话名': res.dims.chatName,
      '发送人': msg.senderName || (msg.senderType === 'bot' ? '智能体' : '未知'),
      '是否@我': res.dims.mentionsMe ? '是' : '否',
      '命中关键词': res.dims.keyword || '',
      '处理动作': meta.action || (res.light === 'OFF' ? '静默' : res.light === 'GREEN' ? '走马灯' : '语音播报'),
      '响应耗时(秒)': meta.latencyMs != null ? String(Math.round(meta.latencyMs / 1000)) : '',
      '判定理由': (res.reasons || []).join(' / '),
      '内容摘要': String(msg.content || '').replace(/\s+/g, ' ').slice(0, 60),
      '消息ID': msg.id || '',
    };
    this.buf.push(row);
    appendFile(this.localPath, JSON.stringify(row) + '\n', 'utf8').catch(() => {});
    if (this.buf.length >= this.flushEvery) this.flush().catch(() => {});
  }

  async flush() {
    if (!this.remote || this.buf.length === 0) return { ok: true, skipped: true };
    const rows = this.buf.splice(0, 200);
    const payload = JSON.stringify({ create_records: rows });
    const r = await larkRun(['base', '+record-batch-create', '--base-token', this.baseToken, '--table-id', this.tableId, '--as', this.as, '--format', 'json', '--json', payload], { timeoutMs: 60000 });
    if (r.ok) this.stats.written += rows.length;
    else { this.stats.failed += rows.length; this.buf.unshift(...rows); }
    return { ok: r.ok, n: rows.length, error: r.ok ? '' : (r.error || r.stderr || '').slice(0, 300) };
  }
}
