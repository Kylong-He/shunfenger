// tray/main.cjs —— 顺风耳菜单栏图标（Electron）
// 常驻系统菜单栏/任务栏：图标+角标数字显示最高紧急级别，点开是紧凑"智能未读中心"。
// 纯展示层：所有数据来自本机 Node 服务 http://127.0.0.1:7788（不直连飞书、不存数据）。
const { app, Tray, BrowserWindow, nativeImage, shell, Menu } = require('electron');
const path = require('node:path');
const http = require('node:http');

const PORT = parseInt(process.env.SFE_PANEL_PORT || '7788', 10);
const assets = path.join(__dirname, 'assets');
app.dock?.hide();

function api(p, opts = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: opts.method || 'GET', ...(opts.body ? { headers: { 'content-type': 'application/json' } } : {}) }, (res) => {
      let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve({}); } });
    });
    req.on('error', () => resolve(null));
    if (opts.body) req.write(JSON.stringify(opts.body));
    req.end();
  });
}

function iconFor(counts) {
  const name = counts.RED > 0 ? 'red' : counts.YELLOW > 0 ? 'yellow' : counts.GREEN > 0 ? 'green' : 'gray';
  const img = nativeImage.createFromPath(path.join(assets, `${name}.png`));
  if (process.platform === 'darwin') img.setTemplateImage(false);
  return img.resize({ width: 18, height: 18 });
}

let tray = null;
let win = null;
let lastKey = '';

function buildWindow() {
  win = new BrowserWindow({
    width: 350, height: 520, show: false, frame: false, resizable: false,
    transparent: true, fullscreenable: false, skipTaskbar: true,
    alwaysOnTop: true, movable: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  win.loadURL(`http://127.0.0.1:${PORT}/tray`);
  win.on('blur', () => { if (win?.visible) win.hide(); });
  // 主服务还没就绪时页面加载失败，自动重试，避免白屏错误页
  win.webContents.on('did-fail-load', (_e, errorCode, _desc, url) => {
    if (errorCode === -3) return; // 主文档被后续跳转取消，忽略
    if (url.includes('/tray')) setTimeout(() => win.loadURL(`http://127.0.0.1:${PORT}/tray`), 1000);
  });
}

function toggleWin() {
  if (!win) return;
  if (win.isVisible()) { win.hide(); return; }
  const b = tray.getBounds();
  const W = 350;
  let x, y;
  if (process.platform === 'darwin') { x = Math.round(b.x + b.width / 2 - W / 2); y = Math.round(b.y + b.height + 4); }
  else { x = Math.round(b.x + b.width / 2 - W / 2); y = Math.round(b.y - 530); }
  x = Math.max(8, x);
  win.setBounds({ x, y, width: W, height: 520 });
  win.show();
  win.focus();
}

async function refresh() {
  if (!tray) return;
  const s = await api('/api/state');
  if (!s) { tray.setToolTip('顺风耳：与本机服务连接中断'); return; }
  const c = s.counts || {};
  tray.setImage(iconFor(c));
  if (process.platform === 'darwin') {
    tray.setTitle(c.RED > 0 ? `🔴${c.RED}` : c.YELLOW > 0 ? `🟡${c.YELLOW}` : '');
  }
  tray.setToolTip(`顺风耳值守中｜红灯 ${c.RED || 0} · 黄灯 ${c.YELLOW || 0} · 绿灯 ${c.GREEN || 0} · 熄灯 ${c.OFF || 0}`);
  const key = JSON.stringify(c) + (s.speaking || '');
  if (key !== lastKey) { lastKey = key; rebuildMenu(c); }
}

function rebuildMenu(c) {
  const m = Menu.buildFromTemplate([
    { label: `红灯 ${c.RED || 0}　黄灯 ${c.YELLOW || 0}　绿灯 ${c.GREEN || 0}　熄灯 ${c.OFF || 0}`, enabled: false },
    { type: 'separator' },
    { label: '打开消息中心', click: () => toggleWin() },
    { label: '在浏览器打开详细面板', click: () => shell.openExternal(`http://127.0.0.1:${PORT}/`) },
    { type: 'separator' },
    { label: '退出顺风耳', click: async () => { await api('/api/shutdown', { method: 'POST', body: {} }); app.quit(); } },
  ]);
  tray.setContextMenu(m);
}

app.whenReady().then(() => {
  tray = new Tray(nativeImage.createFromPath(path.join(assets, 'gray.png')).resize({ width: 18, height: 18 }));
  tray.setToolTip('顺风耳值守中');
  tray.on('click', () => toggleWin());
  buildWindow();
  refresh();
  setInterval(refresh, 2000);
});

// 本机服务退出时图标一起退出
let misses = 0;
setInterval(async () => {
  const s = await api('/api/state');
  if (s === null) { misses++; if (misses >= 3) app.quit(); } else misses = 0;
}, 5000);
