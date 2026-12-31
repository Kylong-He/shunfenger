// announcer.mjs —— 红绿灯播报调度器
//   RED    红灯：立即 kill 当前 TTS 子进程（真·打断）插播；确认动作由面板/形象完成
//   YELLOW 黄灯：句间插入——不打断当前这句，播完立刻插到队首
//   GREEN  绿灯：默认只入面板计数、不发声；用户在面板点击后由 flushManual 合并走马灯播报
//   OFF    熄灯：只记台账不发声；面板可选手动播放
import { renderDigest } from './classify.mjs';

const RANK = { RED: 0, YELLOW: 1, GREEN: 2, OFF: 3 };

export class Announcer {
  constructor({ speaker, cfg, onEvent = () => {} }) {
    this.speaker = speaker;
    this.cfg = cfg;
    this.onEvent = onEvent;
    this.urgent = [];       // RED/YELLOW，按 rank + 时间排序
    this.digestBuf = [];    // GREEN（仅 cfg.digest.auto === true 的兼容模式使用）
    this.running = false;
    this.busy = false;
    this.paused = false;    // 语音暂停：消息照常分类计数，但不发声、不补播
    this.manualCancel = false;
    this.stats = { spoken: 0, interrupted: 0, digests: 0, silenced: 0, red: 0, yellow: 0, green: 0, off: 0 };
    this._digestTimer = null;
  }

  start() {
    this.running = true;
    // 自动走马灯仅在显式开启时运行；新交互默认关闭，绿灯由用户在面板手动触发
    if (this.cfg.digest?.auto === true) {
      const iv = this.cfg.digest?.intervalMs ?? 25000;
      this._digestTimer = setInterval(() => { this._flushDigest().catch(() => {}); }, iv);
    }
    this._loop().catch((e) => this.onEvent('error', e));
  }

  stop() {
    this.running = false;
    if (this._digestTimer) clearInterval(this._digestTimer);
    this.speaker.interrupt();
  }

  // 语音暂停/继续：暂停期间红黄也只入列表，不发声；恢复后不补播暂停期间的消息
  setPaused(p) {
    this.paused = p;
    if (p) {
      this.urgent.length = 0;
      this.manualCancel = true;
      this.speaker.interrupt();
    } else {
      this.manualCancel = false;
    }
    return this.paused;
  }

  // 一键清除：停掉当前播报并放弃手动批次剩余内容（不动自动红黄队列）
  cancelManual() {
    this.manualCancel = true;
    this.speaker.interrupt();
  }

  // 一键清除：停掉当前播报并放弃全部待播
  cancelAll() {
    this.urgent.length = 0;
    this.digestBuf.length = 0;
    this.manualCancel = true;
    this.speaker.interrupt();
  }

  // 入队：返回是否触发了打断
  push(item) {
    const L = item.res.light;
    this.stats[{ RED: 'red', YELLOW: 'yellow', GREEN: 'green', OFF: 'off' }[L]]++;
    if (L === 'OFF') { this.stats.silenced++; this.onEvent('silenced', item); return false; }
    if (L === 'GREEN') {
      if (this.cfg.digest?.auto === true) this.digestBuf.push(item);
      this.onEvent('buffered', item);
      return false;
    }
    if (this.paused) { this.onEvent('paused-skip', item); return false; }

    this.urgent.push(item);
    this.urgent.sort((a, b) => (RANK[a.res.light] - RANK[b.res.light]) || (a.msg.createTime - b.msg.createTime));
    this.onEvent('queued', item);

    if (L === 'RED' && this.busy) {
      this.speaker.interrupt();
      this.stats.interrupted++;
      this.onEvent('barge-in', item);
      return true;
    }
    return false;
  }

  // 面板手动触发：digest=true 合并成一段走马灯；false 逐条播
  // interrupt=true（红灯）：打断当前播报后插播；普通播放遇到正在播报直接拒绝，避免声音叠在一起
  async flushManual(items, { digest = true, interrupt = false } = {}) {
    if (!items?.length) return { played: 0 };
    if (this.paused) return { played: 0, paused: true };
    // 红灯抢占：先打断当前语音，等播放锁释放（普通请求则直接拒绝，不叠播）
    if (interrupt && (this.busy || this.manualActive)) {
      this.speaker.interrupt();
      let waited = 0;
      while ((this.busy || this.manualActive) && waited < 3000) { await sleep(50); waited += 50; }
    }
    if (this.paused) return { played: 0, paused: true };
    if (this.manualActive || this.busy) return { played: 0, busy: true };
    this.manualActive = true;
    this.manualCancel = false;
    this.busy = true;
    let played = 0;
    try {
      if (digest) {
        const text = renderDigest(items, this.cfg);
        this.stats.digests++;
        this.onEvent('digest-start', { count: items.length, text, items });
        await this.speaker.speak(text);
        if (!this.manualCancel && !this.paused) played = items.length;
        this.onEvent('digest-end', { count: items.length });
      } else {
        for (const it of items) {
          if (this.manualCancel || this.paused) break;
          this.onEvent('speak-start', it);
          await this.speaker.speak(it.utterance);
          if (this.manualCancel || this.paused) break;
          this.stats.spoken++;
          played++;
          this.onEvent('speak-end', it);
        }
      }
    } finally {
      this.busy = false;
      this.manualActive = false;
      this.manualCancel = false;
    }
    return { played };
  }

  async _flushDigest() {
    if (!this.running || this.digestBuf.length === 0) return;
    if (this.busy) { setTimeout(() => { this._flushDigest().catch(() => {}); }, 2000); return; }
    const max = this.cfg.digest?.maxItems ?? 5;
    const batch = this.digestBuf.splice(0, max);
    await this.flushManual(batch, { digest: true });
  }

  async _loop() {
    while (this.running) {
      if (this.urgent.length === 0 || this.paused) { await sleep(80); continue; }
      const item = this.urgent.shift();
      this.busy = true;
      this.onEvent('speak-start', item);
      const r = await this.speaker.speak(item.utterance);
      this.busy = false;
      if (r?.interrupted) {
        // 被红灯打断：黄灯放回队首等待重播；红灯视为已送达（避免重复念紧急告警）
        if (item.res.light === 'YELLOW') this.urgent.unshift(item);
        this.onEvent('speak-aborted', item);
      } else {
        this.stats.spoken++;
        this.onEvent('speak-end', item);
      }
      await sleep(120);
    }
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
