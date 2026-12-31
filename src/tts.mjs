// tts.mjs —— 跨平台语音输出层
// 引擎：
//   edge  神经网络语音（msedge-tts，在线；失败自动降级到系统离线语音）—— 默认
//   sapi  Windows 离线语音（System.Speech，Huihui）
//   say   macOS 离线语音（系统自带 say，Ting-Ting）
//   none  不发声
// 关键能力：speak(text) 顺序播报 + interrupt() 立即打断 —— P0 紧急消息插入的物理基础
import { spawn } from 'node:child_process';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';

// Windows SAPI 脚本：文本通过环境变量传递，避免引号/中文/换行转义问题
const PS_SAPI = [
  'Add-Type -AssemblyName System.Speech',
  '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  'try { $s.SelectVoice($env:SFE_VOICE) } catch { }',
  '$s.Rate = [int]$env:SFE_RATE',
  '$s.Volume = [int]$env:SFE_VOLUME',
  '$s.Speak($env:SFE_TEXT)',
  '$s.Dispose()',
].join('; ');

// Windows 播放 mp3：MediaPlayer 打开后阻塞到自然时长结束（进程被 kill 即打断）
const PS_MP3 = [
  'Add-Type -AssemblyName presentationCore',
  '$p = New-Object System.Windows.Media.MediaPlayer',
  '$p.Open([Uri]$env:SFE_MP3)',
  '$n=0; while(-not $p.NaturalDuration.HasTimeSpan -and $n -lt 60){ Start-Sleep -Milliseconds 100; $n++ }',
  'if($p.NaturalDuration.HasTimeSpan){ $p.Play(); Start-Sleep -Seconds ([math]::Ceiling($p.NaturalDuration.TimeSpan.TotalSeconds)+0.3); $p.Stop(); $p.Close() }',
].join('; ');

function encodePs(script) { return Buffer.from(script, 'utf16le').toString('base64'); }

let edgeModule = null;
async function loadEdgeTTS() {
  if (edgeModule) return edgeModule;
  edgeModule = await import('msedge-tts');   // 只有选 edge 引擎时才动态加载
  return edgeModule;
}

export class Speaker {
  constructor(opts = {}) {
    this.engine = opts.engine || 'edge';
    this.voice = opts.voice || '';             // 显式指定离线音色；留空=系统自动选择（macOS 新版常未预装 Tingting，写死会静默失败）
    this.edgeVoice = opts.edgeVoice || 'zh-CN-XiaoxiaoNeural'; // 晓晓；其他：zh-CN-YunxiNeural(云希)、zh-CN-XiaoyiNeural
    this.rate = opts.rate ?? 2;               // SAPI 语速 -10..10
    this.volume = opts.volume ?? 100;
    this.maxChars = opts.maxChars ?? 320;
    this.fallback = opts.fallback || 'auto';  // auto | sapi | say | none
    this.shell = opts.shell || 'powershell.exe';
    this.current = null;                       // 当前播报子进程
    this.abortToken = 0;
    this.interrupted = false;
    this.onEvent = opts.onEvent || (() => {});
    this._sapiEncoded = encodePs(PS_SAPI);
    this._mp3Encoded = encodePs(PS_MP3);
    this._tmpSeq = 0;
  }

  // 播报前清洗：去控制字符、压空白、URL 与 ID 折叠，避免 TTS 念出一串乱码
  _clean(text) {
    return String(text ?? '')
      .replace(/\r/g, ' ')
      .replace(/[ \t　]+/g, ' ')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      .replace(/https?:\/\/\S+/g, '（链接）')
      .replace(/\b(?:om|oc|ou|cli)_[A-Za-z0-9]{6,}\b/g, '')
      .replace(/@_user_\d+/g, '')
      .replace(/[🀀-🫿☀-➿⬀-⯿️←-⇿]/gu, '')
      .trim()
      .slice(0, this.maxChars);
  }

  interrupt() {
    this.abortToken++;
    if (this.current) {
      this.interrupted = true;
      try { this.current.kill('SIGKILL'); } catch { /* ignore */ }
      this.current = null;
      this.onEvent('interrupt');
      return true;
    }
    return false;
  }

  get speaking() { return this.current !== null; }

  // 离线兜底引擎选择
  _fallbackEngine() {
    if (this.fallback !== 'auto') return this.fallback === 'sapi' && !isWin ? 'none' : this.fallback;
    if (isWin) return 'sapi';
    if (isMac) return 'say';
    return 'none';
  }

  speak(text) {
    const t = this._clean(text);
    if (!t) return Promise.resolve({ ok: true, skipped: true });
    if (this.engine === 'none') {
      this.onEvent('speak-text', t);
      return Promise.resolve({ ok: true, silent: true, text: t });
    }
    if (this.engine === 'edge') return this._speakEdge(t);
    if (this.engine === 'sapi') return isWin ? this._speakSapi(t) : this._speakOffline(t);
    if (this.engine === 'say') return isMac ? this._speakSay(t) : this._speakOffline(t);
    return this._speakOffline(t);
  }

  // ---- edge 在线神经网络语音：合成 mp3 再用系统播放器播放 ----
  async _speakEdge(text) {
    const token = ++this.abortToken;
    let mp3Path;
    try {
      const { MsEdgeTTS, OUTPUT_FORMAT } = await loadEdgeTTS();
      const tts = new MsEdgeTTS();
      await tts.setMetadata(this.edgeVoice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioStream } = tts.toStream(text);
      const chunks = [];
      audioStream.on('data', (c) => chunks.push(c));
      await new Promise((res, rej) => {
        audioStream.on('close', res);
        audioStream.on('error', rej);
        setTimeout(() => rej(new Error('edge-tts timeout')), 10000);
      });
      if (token !== this.abortToken) return { ok: true, skipped: true, aborted: true };
      mp3Path = join(tmpdir(), `sfe-tts-${process.pid}-${++this._tmpSeq}.mp3`);
      await mkdir(tmpdir(), { recursive: true });
      await writeFile(mp3Path, Buffer.concat(chunks));
    } catch (e) {
      this.onEvent('tts-fallback', 'edge→' + this._fallbackEngine() + ': ' + String(e.message || e).slice(0, 120));
      return this._speakOffline(text);   // 断网/接口异常：自动降级离线语音
    }
    return this._playMp3(mp3Path, text, token);
  }

  // 跨平台 mp3 播放（阻塞到播完；kill 子进程即打断）
  _playMp3(mp3Path, spokenText, token) {
    let cmd, args, shellSet;
    if (isMac) {
      cmd = 'afplay'; args = [mp3Path]; shellSet = false;
    } else if (isWin) {
      cmd = this.shell;
      args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', this._mp3Encoded];
      shellSet = { windowsHide: true };
    } else {
      // Linux：优先 ffplay，其次 mpg123
      cmd = 'ffplay'; args = ['-nodisp', '-autoexit', '-loglevel', 'quiet', mp3Path]; shellSet = false;
    }
    return new Promise((resolve) => {
      this.interrupted = false;
      const env = { ...process.env, SFE_MP3: mp3Path };
      const child = isWin
        ? spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env })
        : spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      this.current = child;
      let err = '';
      child.stderr?.on('data', (d) => { err += d.toString(); });
      child.on('error', (e) => {
        if (this.current === child) this.current = null;
        if (!isWin && /ENOENT/.test(String(e))) { this.onEvent('tts-fallback', 'no player → offline'); resolve(this._speakOffline(spokenText)); return; }
        resolve(this._speakOffline(spokenText));
      });
      child.on('close', (code) => {
        rm(mp3Path, { force: true }).catch(() => {});
        if (token !== this.abortToken) { resolve({ ok: true, aborted: true }); return; }
        const wasInterrupted = this.interrupted;
        if (this.current === child) this.current = null;
        this.onEvent(wasInterrupted ? 'interrupted' : 'spoken', spokenText);
        resolve({ ok: code === 0 || wasInterrupted, code, interrupted: wasInterrupted, error: err.trim().slice(0, 200), engine: 'edge' });
      });
    });
  }

  // ---- Windows SAPI 离线 ----
  _speakSapi(text) {
    return new Promise((resolve) => {
      this.interrupted = false;
      const child = spawn(this.shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', this._sapiEncoded], {
        windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, SFE_TEXT: text, SFE_VOICE: this.voice, SFE_RATE: String(this.rate), SFE_VOLUME: String(this.volume) },
      });
      this.current = child;
      let err = '';
      child.stderr.on('data', (d) => { err += d.toString(); });
      child.on('error', () => { this.current = null; resolve({ ok: false, error: 'sapi spawn error' }); });
      child.on('close', (code) => {
        const wasInterrupted = this.interrupted;
        if (this.current === child) this.current = null;
        this.onEvent(wasInterrupted ? 'interrupted' : 'spoken', text);
        resolve({ ok: code === 0 || wasInterrupted, code, interrupted: wasInterrupted, error: err.trim().slice(0, 300), engine: 'sapi' });
      });
    });
  }

  // ---- macOS say 离线 ----
  _speakSay(text) {
    return new Promise((resolve) => {
      this.interrupted = false;
      const rate = 175 + this.rate * 8;   // 把 -10..10 映射到 say 的 wpm（默认约 175）
      const args = ['-r', String(rate)];
      if (this.voice) args.splice(0, 0, '-v', this.voice); // 未配置音色则让系统自动选择
      args.push(text);
      const child = spawn('say', args, { stdio: 'ignore' });
      this.current = child;
      child.on('error', () => { this.current = null; resolve({ ok: false, error: 'say spawn error' }); });
      child.on('close', (code) => {
        const wasInterrupted = this.interrupted;
        if (this.current === child) this.current = null;
        this.onEvent(wasInterrupted ? 'interrupted' : 'spoken', text);
        resolve({ ok: code === 0 || wasInterrupted, code, interrupted: wasInterrupted, engine: 'say' });
      });
    });
  }

  // 离线兜底（edge 不可用时）
  _speakOffline(text) {
    const fb = this._fallbackEngine();
    if (fb === 'sapi' && isWin) return this._speakSapi(text);
    if (fb === 'say' && isMac) return this._speakSay(text);
    this.onEvent('speak-text', text);
    return Promise.resolve({ ok: true, silent: true, text, engine: 'none' });
  }
}
