// tray-app.mjs —— 启动 Electron 菜单栏图标（tray/main.cjs）
// electron 通过 npm 安装；找不到时给出明确安装提示，不影响主程序其他能力。
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const TRAY_ENTRY = join(HERE, '..', 'tray', 'main.cjs');

export function startTrayApp({ port = 7788, onLog = () => {}, onError = () => {} } = {}) {
  let electronPath = null;
  try {
    const electronExports = require('electron');
    electronPath = typeof electronExports === 'string' ? electronExports : electronExports?.default;
  } catch { /* 未安装 electron */ }

  if (!electronPath) {
    onError('未安装 electron，请先在本目录执行：npm install（托盘图标不可用，浏览器面板不受影响）');
    return { kill() {}, available: false, invocation: 'tray(electron missing)' };
  }

  const args = [
    // 屏蔽 Chromium 图形探测类无害日志（EGL Bad attribute 等）
    '--disable-logging', '--log-level=3',
    TRAY_ENTRY,
  ];
  // Linux/root 环境（含自动化沙箱）需要关闭 Chromium 沙箱才能启动
  if (process.platform === 'linux' || typeof process.getuid === 'function' && process.getuid() === 0) args.unshift('--no-sandbox');

  const child = spawn(electronPath, args, {
    windowsHide: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SFE_PANEL_PORT: String(port) },
  });
  // 双保险：即使底层仍输出图形/总线类警告，也不转发到主终端
  const NOISE = /devtools|electron security|gl_display|egl|gpu_|libva|vulkan|dbus|bus\.cc|fontconfig|inotify|netlink|ssl_client_socket|cert_verify/i;
  child.stdout.on('data', (d) => { const m = d.toString().trim(); if (m && !NOISE.test(m)) onLog(m); });
  child.stderr.on('data', (d) => { const m = d.toString().trim(); if (m && !NOISE.test(m)) onError(m.slice(0, 300)); });
  child.on('error', (e) => onError('electron 启动失败: ' + e.message));

  return {
    available: true,
    kill() { try { child.kill('SIGKILL'); } catch { /* ignore */ } },
    invocation: 'electron tray',
  };
}
