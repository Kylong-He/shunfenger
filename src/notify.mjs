// notify.mjs —— 桌面通知（P0/P1 弹窗），补足"桌面级"存在感
// Windows：System.Windows.Forms 气泡（需 -STA）；macOS：osascript 通知；其他平台跳过。
// 失败一律静默降级，不影响主流程。
import { spawn } from 'node:child_process';

const PS = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$n = New-Object System.Windows.Forms.NotifyIcon',
  '$n.Icon = [System.Drawing.SystemIcons]::Information',
  '$n.Visible = $true',
  '$n.ShowBalloonTip(6000, $env:SFE_TITLE, $env:SFE_BODY, [System.Windows.Forms.ToolTipIcon]::Warning)',
  'Start-Sleep -Seconds 7',
  '$n.Dispose()',
].join('; ');

const encoded = Buffer.from(PS, 'utf16le').toString('base64');

// osascript 字符串转义：反斜杠与双引号
const osaEscape = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

export function notify(title, body, { enabled = true } = {}) {
  if (!enabled) return;
  try {
    if (process.platform === 'win32') {
      const c = spawn('powershell.exe', ['-STA', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        windowsHide: true, stdio: 'ignore',
        env: { ...process.env, SFE_TITLE: String(title).slice(0, 60), SFE_BODY: String(body).slice(0, 240) },
      });
      c.on('error', () => {});
      c.unref?.();
    } else if (process.platform === 'darwin') {
      const script = `display notification "${osaEscape(String(body).slice(0, 240))}" with title "${osaEscape(String(title).slice(0, 60))}" sound name "default"`;
      const c = spawn('osascript', ['-e', script], { stdio: 'ignore' });
      c.on('error', () => {});
      c.unref?.();
    }
  } catch { /* ignore */ }
}
