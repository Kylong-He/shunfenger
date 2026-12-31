// mascot.mjs —— 桌面助手形象桥接层（Node <-> PowerShell WinForms 子进程）
// 协议：stdin 逐行 JSON 指令；stdout 逐行 JSON 事件
//   指令: light{color,text,ms} | marquee{text} | speaking{value} | pending{count}
//         card{id,color,title,text} | card-close | config{avatar,size,showMarquee,pod,x,y} | hide | show | quit
//   事件: ready | light | avatar | avatar-reset | error | ack{id,action} | config-applied | moved | dblclick | bye | quit-by-user
// 设计：形象进程是"锦上添花"，任何异常都降级为 no-op，绝不影响播报主链路
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PS1 = resolve(HERE, '..', 'desktop', 'mascot.ps1');

export class Mascot extends EventEmitter {
  constructor(cfg = {}) {
    super();
    this.cfg = cfg;
    this.child = null;
    this.alive = false;
    this.ready = false;
    this.light = 'GREEN';
    this._buf = '';
  }

  start() {
    const m = this.cfg || {};
    const args = ['-STA', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1];
    if (m.avatar?.path) args.push('-AvatarPath', m.avatar.path);
    if (m.avatar?.size) args.push('-Size', String(m.avatar.size));
    if (m.position?.x >= 0 && m.position?.y >= 0) args.push('-PosX', String(m.position.x), '-PosY', String(m.position.y));
    if (m.showMarquee === false) args.push('-NoMarquee');
    if (m.pod === false) args.push('-NoPod');
    try {
      this.child = spawn('powershell.exe', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false });
    } catch (e) { this.alive = false; return this; }
    this.alive = true;
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => this._onData(d));
    this.child.stderr.on('data', (d) => this.emit('stderr', String(d).trim()));
    this.child.on('exit', (code) => { this.alive = false; this.ready = false; this.emit('exit', code); });
    this.child.on('error', () => { this.alive = false; });
    this.child.stdin.on('error', () => { this.alive = false; });
    return this;
  }

  _onData(chunk) {
    this._buf += chunk;
    let i;
    while ((i = this._buf.indexOf('\n')) >= 0) {
      const line = this._buf.slice(0, i).trim();
      this._buf = this._buf.slice(i + 1);
      if (!line) continue;
      let o = null;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.event === 'ready') this.ready = true;
      if (o.event === 'light') this.light = o.color;
      this.emit(o.event || 'unknown', o);
      this.emit('*', o);
    }
  }

  send(obj) {
    if (!this.alive || !this.child || this.child.stdin.destroyed) return false;
    try { this.child.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch { this.alive = false; return false; }
  }

  // ---- 高层语义 API ----
  setLight(color, text, ms) { this.light = color; return this.send({ cmd: 'light', color, text: text || '', ms: ms || 0 }); }
  marquee(text) { return this.send({ cmd: 'marquee', text }); }
  setSpeaking(v) { return this.send({ cmd: 'speaking', value: !!v }); }
  setPending(n) { return this.send({ cmd: 'pending', count: n | 0 }); }
  showCard({ id, title, text, color = 'RED' }) { return this.send({ cmd: 'card', id, color, title, text }); }
  closeCard() { return this.send({ cmd: 'card-close' }); }
  applyConfig(o) { return this.send({ cmd: 'config', ...o }); }
  hide() { return this.send({ cmd: 'hide' }); }
  show() { return this.send({ cmd: 'show' }); }
  quit() { if (!this.alive) return; this.send({ cmd: 'quit' }); setTimeout(() => { try { this.child?.kill(); } catch {} }, 1200); }
}
