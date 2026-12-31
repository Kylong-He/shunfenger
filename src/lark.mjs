// lark.mjs —— lark-cli 调用封装（官方 @larksuite/cli，bin 名就是 lark-cli）
// 说明：优先用全局安装的 lark-cli；没有则回退 npx -y @larksuite/cli@latest（首次会慢几秒）
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';

let RESOLVED = null;

function resolveCli() {
  if (process.env.LARK_CLI) return { cmd: process.env.LARK_CLI, pre: [] };
  if (RESOLVED) return RESOLVED;
  try {
    const w = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(w, ['lark-cli'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const first = out.split(/\r?\n/)[0];
    if (first) { RESOLVED = { cmd: first, pre: [] }; return RESOLVED; }
  } catch { /* fall through */ }
  const npmCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  RESOLVED = { cmd: npmCmd, pre: ['-y', '@larksuite/cli@latest'] };
  return RESOLVED;
}

export function cliInvocation() {
  const { cmd, pre } = resolveCli();
  return [cmd, ...pre].join(' ');
}

// 一次性命令：返回 stdout 字符串
export function larkRun(args, { timeoutMs = 60000, as } = {}) {
  const { cmd, pre } = resolveCli();
  const full = [...pre, ...args];
  if (as) full.push('--as', as);
  return new Promise((resolve) => {
    const child = spawn(cmd, full, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
    let out = ''; let err = ''; let done = false;
    const kill = setTimeout(() => { if (!done) { done = true; try { child.kill('SIGKILL'); } catch {} resolve({ ok: false, error: 'timeout', stdout: out, stderr: err }); } }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { if (!done) { done = true; clearTimeout(kill); resolve({ ok: false, error: String(e.message || e), stdout: out, stderr: err }); } });
    child.on('close', (code) => {
      if (done) return; done = true; clearTimeout(kill);
      resolve({ ok: code === 0, code, stdout: out, stderr: err });
    });
  });
}

export async function larkJson(args, opts) {
  const r = await larkRun(args, opts);
  if (!r.ok) return { ok: false, error: r.error || (r.stderr || '').trim().slice(0, 400), raw: r.stdout };
  try { return { ok: true, data: JSON.parse(r.stdout) }; }
  catch (e) { return { ok: false, error: 'json-parse: ' + e.message, raw: r.stdout.slice(0, 800) }; }
}

// 长驻事件流：spawn `lark-cli event consume <key>`，按 NDJSON 逐行回调
export function larkConsume(eventKey, onEvent, { as = 'bot', extraArgs = [], onError = () => {} } = {}) {
  const { cmd, pre } = resolveCli();
  const args = [...pre, 'event', 'consume', eventKey, '--as', as, ...extraArgs];
  const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      if (!line.startsWith('{')) continue;     // 跳过 ready/进度等非 JSON 行
      try { onEvent(JSON.parse(line)); } catch (e) { onError('parse: ' + e.message + ' :: ' + line.slice(0, 200)); }
    }
  });
  let errBuf = '';
  child.stderr.on('data', (d) => {
    errBuf += d.toString();
    if (errBuf.length > 4000) errBuf = errBuf.slice(-2000);
    const s = d.toString().trim();
    if (s) onError('stderr: ' + s.slice(0, 300));
  });
  child.on('close', (code) => onError(`event stream closed (code=${code}) ${errBuf.slice(-300)}`));
  child.on('error', (e) => onError('spawn: ' + String(e.message || e)));
  return {
    child,
    kill() { try { child.kill('SIGKILL'); } catch {} },
    invocation: [cmd, ...args].join(' '),
  };
}
