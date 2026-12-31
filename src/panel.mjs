// panel.mjs —— 顺风耳本地面板（零依赖，Mac/Windows 通用）
// 启动一个本地网页：四档消息计数常驻显示；红灯/黄灯到达直接语音播报，
// 绿灯、熄灯攒着，用户在面板上点对应档位才开始走马灯播报；红灯需手动"确认处理"。
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const TRAY_PAGE = join(HERE, '..', 'tray', 'popup.html');

const LEVELS = [
  { key: 'RED', cn: '红灯 · 立即处理', color: '#e5484d' },
  { key: 'YELLOW', cn: '黄灯 · 待沟通', color: '#f5a623' },
  { key: 'GREEN', cn: '绿灯 · 可了解', color: '#3aa675' },
  { key: 'OFF', cn: '熄灯 · 静音消息', color: '#7a828e' },
];

const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>顺风耳消息面板</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0;-webkit-user-select:none;user-select:none}
  body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#15181e;color:#eef1f5;min-height:100vh;padding:18px}
  h1{font-size:18px;font-weight:600;margin-bottom:4px}
  .sub{font-size:12px;color:#8b93a1;margin-bottom:16px}
  .grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:14px}
  .card{border-radius:14px;padding:16px 14px;background:#1e232c;border:2px solid #2a313d;min-height:150px;display:flex;flex-direction:column;transition:transform .15s,border-color .15s}
  .card.active{transform:translateY(-3px)}
  .dot{width:12px;height:12px;border-radius:50%;display:inline-block;margin-right:6px}
  .name{font-size:13px;color:#aeb6c2;display:flex;align-items:center}
  .num{font-size:46px;font-weight:700;line-height:1.1;margin:8px 0 2px;font-variant-numeric:tabular-nums}
  .unit{font-size:12px;color:#8b93a1;margin-bottom:auto}
  button{margin-top:10px;border:0;border-radius:9px;padding:9px 8px;font-size:13px;font-weight:600;color:#fff;cursor:pointer;opacity:.92}
  button:active{transform:scale(.97)} button:disabled{opacity:.35;cursor:default}
  .btn-play{background:#2f6fed} .btn-ack{background:#e5484d}
  #status{font-size:12px;color:#8b93a1;margin-bottom:10px}
  .bar{height:4px;border-radius:2px;background:#2a313d;overflow:hidden;margin-bottom:14px}
  .bar i{display:block;height:100%;background:linear-gradient(90deg,#2f6fed,#7aa2ff);width:0;transition:width .2s}
  #feed{background:#1a1e25;border-radius:12px;padding:10px 12px;font-size:12.5px;line-height:1.9;max-height:26vh;overflow:auto}
  .feed-title{color:#8b93a1;margin-bottom:4px}
  .t-red{color:#ff8f92}.t-yellow{color:#ffc46b}.t-green{color:#6fd3a3}.t-off{color:#9aa3b0}
  .topbar{display:flex;align-items:center;gap:10px;margin-bottom:14px}
  .topbar .sub{margin:0;flex:1}
  .toolbtn{border:1px solid #3a4150;background:#232833;color:#eef1f5;border-radius:9px;padding:8px 14px;font-size:13px;font-weight:600;cursor:pointer;margin:0}
  .toolbtn:hover{background:#2c323e} .toolbtn.paused{background:#4a3517;border-color:#f5a623;color:#ffc46b}
  .btn-clear{background:#3a4150}
</style></head><body>
<h1>顺风耳 · 消息面板</h1>
<div class="sub" style="margin-bottom:12px">红/黄灯到达即语音播报；绿灯和熄灯攒在这里，点按钮才念。仅运行在本机，不对外网开放。</div>
<div class="topbar">
  <button class="toolbtn" id="btnPause">⏸ 暂停播报</button>
</div>
<div class="grid" id="grid"></div>
<div id="status"></div>
<div class="bar"><i id="wave"></i></div>
<div id="feed"><div class="feed-title">最近消息</div><div id="feedlist" style="color:#6b7280">等待消息…</div></div>
<script>
const META=${JSON.stringify(LEVELS)};
const grid=document.getElementById('grid');
for(const m of META){
  const el=document.createElement('div');el.className='card';el.id='card-'+m.key;
  el.innerHTML='<div class="name"><span class="dot" style="background:'+m.color+'"></span>'+m.cn+'</div>'
    +'<div class="num" id="num-'+m.key+'">0</div><div class="unit" id="unit-'+m.key+'">条未处理</div>'
    +(m.key==='RED'
      ? '<button class="btn-ack" id="ack-RED">确认已处理</button><button class="btn-play" data-l="RED">再听一遍</button>'
      : '<button class="btn-play" data-l="'+m.key+'">'+(m.key==='YELLOW'?'再听一遍':(m.key==='OFF'?'听听静音消息':'走马灯播报'))+'</button>'
        + '<button class="btn-clear" data-l="'+m.key+'">清除</button>');
  grid.appendChild(el);
}
async function act(action,level){
  await fetch('/api/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action,level})});
  poll();
}
document.querySelectorAll('.btn-play').forEach(b=>b.onclick=()=>act('play',b.dataset.l));
document.querySelectorAll('.btn-clear').forEach(b=>b.onclick=()=>{if(confirm('清除该档全部未读？正在播报的这档语音也会停止。'))act('clear-level',b.dataset.l);});
document.getElementById('ack-RED').onclick=()=>act('ack','RED');
document.getElementById('btnPause').onclick=()=>act('toggle-pause');
function esc(s){const d=document.createElement('div');d.textContent=s;return d.innerHTML;}
async function poll(){
  try{
    const s=await (await fetch('/api/state')).json();
    for(const m of META){
      const n=s.counts[m.key]||0;
      document.getElementById('num-'+m.key).textContent=n;
      document.getElementById('card-'+m.key).classList.toggle('active',n>0);
      const btn=document.querySelector('#card-'+m.key+' .btn-play');
      // 暂停时全部禁播；播放中黄/绿/熄禁用（红灯可打断插播）
      if(btn)btn.disabled=(n===0)||s.paused||(!!s.speaking && m.key!=='RED');
      const clr=document.querySelector('#card-'+m.key+' .btn-clear');
      if(clr)clr.disabled=n===0;
    }
    const ack=document.getElementById('ack-RED'); if(ack)ack.disabled=(s.counts.RED||0)===0;
    const bp=document.getElementById('btnPause');
    bp.textContent=s.paused?'▶ 继续播报':'⏸ 暂停播报';
    bp.classList.toggle('paused',!!s.paused);
    document.getElementById('status').textContent=s.paused?'⏸ 语音已暂停（消息仍在分类计数）':(s.speaking?('🔊 正在播报：'+s.speaking):'✅ 值守中');
    document.getElementById('wave').style.width=s.speaking?'100%':'0%';
    const fl=(s.feed||[]).slice(-8).reverse().map(x=>'<div><span class="t-'+x.l.toLowerCase()+'">●</span> '+esc(x.t)+' <b>'+esc(x.sender)+'</b> '+esc(x.content)).join('');
    document.getElementById('feedlist').innerHTML=fl||'<span style="color:#6b7280">等待消息…</span>';
  }catch(e){document.getElementById('status').textContent='与本机程序连接中断，检查终端是否还在运行';}
}
poll();setInterval(poll,2000);
</script></body></html>`;

export class Panel {
  constructor({ port = 7788, host = '127.0.0.1', openBrowser = true, getState = () => ({}), onAction = () => {}, onShutdown = () => {} } = {}) {
    this.port = port; this.host = host; this.getState = getState; this.onAction = onAction; this.openBrowser = openBrowser; this.onShutdown = onShutdown;
    this.server = null;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._handle(req, res));
      this.server.on('error', reject);
      this.server.listen(this.port, this.host, () => {
        const url = `http://${this.host}:${this.port}/`;
        if (this.openBrowser) this._open(url);
        resolve(url);
      });
    });
  }

  stop() { return new Promise((r) => { try { this.server?.close(r); } catch { r(); } }); }

  _open(url) {
    try {
      const cmd = process.platform === 'darwin' ? ['open', [url]]
        : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
      const c = spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true });
      c.on('error', () => {}); c.unref?.();
    } catch { /* 无桌面环境时静默，用户可手动访问 */ }
  }

  async _handle(req, res) {
    try {
      if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(PAGE); return;
      }
      if (req.method === 'GET' && req.url.startsWith('/tray')) {
        try {
          const html = await readFile(TRAY_PAGE, 'utf8');
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html);
        } catch { res.writeHead(404); res.end('tray page missing'); }
        return;
      }
      if (req.method === 'POST' && req.url.startsWith('/api/shutdown')) {
        res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
        try { await this.onShutdown(); } catch { /* ignore */ }
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/state')) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(this.getState())); return;
      }
      if (req.method === 'POST' && req.url.startsWith('/api/action')) {
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
        req.on('end', () => {
          let p = {};
          try { p = JSON.parse(body || '{}'); } catch { /* ignore */ }
          Promise.resolve(this.onAction(String(p.action || ''), String(p.level || '').toUpperCase(), p))
            .then((result) => {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: true, ...(result || {}) }));
            })
            .catch(() => { try { res.writeHead(500); res.end('{"ok":false}'); } catch { /* ignore */ } });
        });
        return;
      }
      res.writeHead(404); res.end('not found');
    } catch { try { res.writeHead(500); res.end('error'); } catch { /* ignore */ } }
  }
}
