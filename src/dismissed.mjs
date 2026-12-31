// dismissed.mjs —— 已清除/已确认/已听完的消息ID持久化
// 作用：被用户主动消费过的消息，重启后的历史扫描/轮询不再把它带回未读列表。
// 仅持久化真实飞书消息ID（om_ 开头）；云端指令(cloud:)不写盘，mock 演示不启用文件。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export class Dismissed {
  constructor({ file = 'data/dismissed.json', persist = true, max = 3000 } = {}) {
    this.file = file;
    this.persist = persist;
    this.max = max;
    this.ids = new Set();
    this._saving = null;
  }

  async load() {
    if (!this.persist) return;
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8'));
      const arr = Array.isArray(raw?.ids) ? raw.ids : [];
      this.ids = new Set(arr);
    } catch { /* 首次运行无文件，忽略 */ }
  }

  has(id) { return this.ids.has(id); }

  add(id) {
    if (!id || typeof id !== 'string') return;
    if (!id.startsWith('om_')) return;   // 只持久化真实飞书消息ID
    this.ids.add(id);
    if (this.ids.size > this.max) {
      const drop = this.ids.size - this.max;
      let n = 0;
      for (const k of this.ids) { if (n++ >= drop) break; this.ids.delete(k); }
    }
    this._scheduleSave();
  }

  _scheduleSave() {
    if (!this.persist || this._saving) return;
    this._saving = setTimeout(() => {
      this._saving = null;
      this._flush().catch(() => {});
    }, 400);
  }

  async _flush() {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify({ ids: [...this.ids] }));
  }

  async flush() { if (this.persist) await this._flush(); }
}
