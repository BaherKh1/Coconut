// Hero video pipeline on the main thread: worker orchestration, local blob
// cache, bounded ImageBitmap decode window, nearest-frame drawing and the
// 25 fps <video> fallback when WebCodecs is unavailable.
import { clamp, seg } from './math.js';
import { asset } from './assets.js';

const CLIP_A_60 = asset('videos/clip-a-60.mp4');
const CLIP_B_60 = asset('videos/clip-b-60.mp4');
const CLIP_A_25 = asset('videos/clip-a-25.mp4');
const CLIP_B_25 = asset('videos/clip-b-25.mp4');
const BG = '#DED5C4';
const SPLIT = 0.66;
const MAX_BITMAPS = 40;
const MAX_DECODES = 10;
const AHEAD = 28;

export class HeroFrames {
  constructor({ canvas, onFirstFrame, onStatus }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.onFirstFrame = onFirstFrame || (() => {});
    this.onStatus = onStatus || (() => {});
    this.VW = 1;
    this.VH = 1;
    this.pr = 1;
    this.active = true;
    this.hasFrame = false;
    this.firstNotified = false;
    this.blobs = { A: [], B: [] };
    this.totals = { A: 310, B: 310 };
    this.meta = { A: false, B: false };
    this.bitmaps = new Map();
    this.pending = new Set();
    this.activeDecodes = 0;
    this.totalReceived = 0;
    this.fallbackMode = false;
    this.fallbackStarted = false;
    this.clipDone = { A: false, B: false };
    this.heroP = 0;
    this.heroTarget = 0;
    this.holdLastB = false;
    this.curG = 0;
    this.tgtG = 0;
    this.lastDrawnG = null;
    this.lastDrawnSize = '';
    this.worker = null;
    this.workerUrl = null;
    this.encoderUrl = null;
    this.pumpScheduled = false;
    this.stats = { mode: 'worker', receivedA: 0, receivedB: 0, drawn: 0, lastDrawn: null, error: null };
  }

  /* ------------------------------------------------------------- lifecycle */

  start() {
    try {
      const cacheBlob = new Blob([__CACHE_WORKER_SRC__], { type: 'text/javascript' });
      const encoderBlob = new Blob([__ENCODE_WORKER_SRC__], { type: 'text/javascript' });
      this.workerUrl = URL.createObjectURL(cacheBlob);
      this.encoderUrl = URL.createObjectURL(encoderBlob);
      const worker = new Worker(this.workerUrl);
      this.worker = worker;
      worker.onmessage = (event) => this.onWorkerMessage(event.data, worker);
      worker.onerror = (event) => {
        if (this.worker !== worker) return;
        this.stats.error = String((event && event.message) || 'worker error');
        this.startFallback(`worker error: ${this.stats.error}`);
      };
      worker.postMessage({
        type: 'start',
        clips: [
          { id: 'A', url: CLIP_A_60 },
          { id: 'B', url: CLIP_B_60 },
        ],
        encoderUrl: this.encoderUrl,
        encoderCount: 3,
      });
    } catch (err) {
      this.startFallback(String(err && err.message || err));
    }
  }

  onWorkerMessage(msg, worker) {
    if (!msg || this.fallbackMode || this.worker !== worker) return;
    switch (msg.type) {
      case 'meta': {
        const clip = msg.clip;
        this.meta[clip] = true;
        if (Number.isFinite(msg.total) && msg.total > 0) {
          this.setTotal(clip, msg.total);
        }
        break;
      }
      case 'frame': {
        this.acceptFrame(msg.clip, msg.index, msg.blob);
        break;
      }
      case 'clip-done': {
        this.clipDone[msg.clip] = true;
        this.onStatus({ ...this.stats, workerDone: { ...this.clipDone } });
        break;
      }
      case 'all-done': {
        this.onStatus({ ...this.stats, allDone: true });
        break;
      }
      case 'failed': {
        this.stats.error = msg.reason || 'worker failed';
        this.startFallback(`worker failed: ${msg.reason || 'unknown'}`);
        break;
      }
      default:
        break;
    }
  }

  setTotal(clip, total) {
    const old = this.totals[clip];
    if (old === total) return;
    const blobs = this.blobs[clip];
    if (total > blobs.length) blobs.length = total;
    this.totals[clip] = total;
    this.closeAllBitmaps();
  }

  wsUrl(url) {
    // Just returns the direct CDN URL for the fallback <video> elements.
    return url;
  }

  startFallback(reason) {
    if (this.fallbackStarted) return;
    this.fallbackStarted = true;
    this.fallbackMode = true;
    this.stats.mode = 'fallback';
    this.stats.error = reason;
    console.warn('[KALAPA] Hero WebCodecs pipeline failed, using 25 fps fallback:', reason);
    try { if (this.worker) this.worker.terminate(); } catch (_) {}
    this.worker = null;
    if (this.workerUrl) URL.revokeObjectURL(this.workerUrl);
    if (this.encoderUrl) URL.revokeObjectURL(this.encoderUrl);
    this.blobs = { A: [], B: [] };
    this.totals = { A: 130, B: 130 };
    this.meta = { A: true, B: true };
    this.closeAllBitmaps();
    this.clipDone = { A: false, B: false };
    this.runFallback().catch((err) => {
      console.warn('[KALAPA] 25 fps fallback failed:', err);
      this.stats.error = `${reason}; fallback: ${err && err.message || err}`;
    });
  }

  /* ---------------------------------------------------------- frame intake */

  acceptFrame(clip, index, blob) {
    if (!blob || !Number.isInteger(index) || index < 0) return;
    const arr = this.blobs[clip];
    if (index >= arr.length) arr.length = index + 1;
    if (arr[index]) return;
    arr[index] = blob;
    this.totalReceived++;
    if (clip === 'A') this.stats.receivedA++;
    else this.stats.receivedB++;
    this.schedulePump();
  }

  get totalFrames() {
    return this.totals.A + this.totals.B;
  }

  getBlob(g) {
    if (g < 0 || g >= this.totalFrames) return null;
    if (g < this.totals.A) return this.blobs.A[g] || null;
    return this.blobs.B[g - this.totals.A] || null;
  }

  indexForP(p) {
    const A = this.totals.A;
    const B = this.totals.B;
    p = clamp(p);
    if (p < SPLIT) return Math.round((p / SPLIT) * (A - 1));
    return A + Math.round(((p - SPLIT) / (1 - SPLIT)) * (B - 1));
  }

  /* ------------------------------------------------------------ public API */

  resize(VW, VH) {
    this.VW = VW;
    this.VH = VH;
    this.pr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(VW * this.pr));
    const h = Math.max(1, Math.round(VH * this.pr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.lastDrawnG = null;
    this.lastDrawnSize = `${w}x${h}`;
    this.schedulePump();
  }

  setActive(active) {
    if (active === this.active) return;
    this.active = active;
    if (!active) {
      this.canvas.style.visibility = 'hidden';
      // Release GPU/CPU bitmaps while the hero canvas is not being shown; the
      // JPEG blobs remain and frames can be decoded again in milliseconds.
      this.closeAllBitmaps();
    } else {
      if (this.hasFrame) this.canvas.style.visibility = 'visible';
    }
    this.schedulePump();
  }

  setProgress(heroP, heroTarget, T) {
    this.heroP = heroP;
    this.heroTarget = heroTarget;
    this.holdLastB = T > 0;
    this.schedulePump();
  }

  closeAllBitmaps() {
    for (const bmp of this.bitmaps.values()) {
      try { bmp.close(); } catch (_) {}
    }
    this.bitmaps.clear();
    this.lastDrawnG = null;
    this.pending.clear();
  }

  /* ------------------------------------------------------- decode window */

  currentRange() {
    const last = this.totalFrames - 1;
    const cur = this.curG;
    const tgt = this.tgtG;
    let lo, hi;
    if (this.holdLastB) {
      lo = Math.max(0, cur - 2);
      hi = Math.min(last, cur + 2);
    } else if (tgt >= cur) {
      lo = Math.max(0, cur - 2);
      hi = Math.min(last, Math.max(Math.min(tgt, cur + AHEAD), Math.min(last, cur + 3)));
    } else {
      hi = Math.min(last, cur + 2);
      lo = Math.max(0, Math.max(tgt, cur - AHEAD));
      lo = Math.min(lo, Math.max(0, cur - 3));
    }
    return [lo, hi];
  }

  schedulePump() {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  /**
   * The stream frontier: the newest frame encoded so far. When the user asks
   * for a frame the worker has not reached yet, the canvas previews the
   * leading edge so scrubbing stays fluid until the exact frame lands.
   */
  frontierG() {
    const A = this.totals.A;
    const bArr = this.blobs.B;
    const bLim = Math.min(bArr.length, this.totals.B);
    for (let i = bLim - 1; i >= 0; i--) if (bArr[i]) return A + i;
    const aArr = this.blobs.A;
    const aLim = Math.min(aArr.length, A);
    for (let i = aLim - 1; i >= 0; i--) if (aArr[i]) return i;
    return -1;
  }

  pump() {
    if (!this.active) return;
    const last = this.totalFrames - 1;
    const wantG = clamp(this.holdLastB ? last : this.indexForP(this.heroP), 0, last);
    this.tgtG = clamp(this.holdLastB ? last : this.indexForP(this.heroTarget), 0, last);
    let curG = wantG;
    if (!this.getBlob(wantG)) {
      const frontier = this.frontierG();
      curG = frontier >= 0 ? frontier : wantG;
    }
    this.needG = wantG;
    this.curG = curG;
    const [lo, hi] = this.currentRange();
    const protectedSet = new Set();
    for (let g = lo; g <= hi; g++) protectedSet.add(g);

    // Start decodes for missing frames in range, closest to the needed frame first.
    if (this.activeDecodes < MAX_DECODES) {
      const candidates = [];
      for (let g = lo; g <= hi; g++) {
        if (this.bitmaps.has(g) || this.pending.has(g)) continue;
        if (!this.getBlob(g)) continue;
        candidates.push(g);
      }
      candidates.sort((a, b) => Math.abs(a - this.curG) - Math.abs(b - this.curG) || Math.abs(a - this.tgtG) - Math.abs(b - this.tgtG));
      for (const g of candidates) {
        if (this.activeDecodes >= MAX_DECODES) break;
        const blob = this.getBlob(g);
        this.pending.add(g);
        this.activeDecodes++;
        createImageBitmap(blob).then((bmp) => {
          this.pending.delete(g);
          this.activeDecodes--;
          if (!this.active) {
            try { bmp.close(); } catch (_) {}
            return;
          }
          this.bitmaps.set(g, bmp);
          this.evictBitmaps(protectedSet);
          this.schedulePump();
        }).catch(() => {
          this.pending.delete(g);
          this.activeDecodes--;
          this.schedulePump();
        });
      }
    }

    // Draw the ready bitmap closest to the needed frame, only when it changes.
    if (this.bitmaps.size > 0) {
      let best = null;
      let bestD = Infinity;
      for (const [g, bmp] of this.bitmaps) {
        const d = Math.abs(g - this.curG) + (g === this.curG ? 0 : 0.001);
        if (d < bestD) { bestD = d; best = { g, bmp }; }
      }
      if (best) {
        const sizeKey = `${this.canvas.width}x${this.canvas.height}`;
        if (best.g !== this.lastDrawnG || sizeKey !== this.lastDrawnSize) {
          this.drawBitmap(best.g, best.bmp);
          this.lastDrawnG = best.g;
          this.lastDrawnSize = sizeKey;
        }
        const stale = this.canvas.style.visibility !== 'visible';
        if (stale) this.canvas.style.visibility = 'visible';
      }
    }
  }

  evictBitmaps(protectedSet) {
    if (this.bitmaps.size <= MAX_BITMAPS) return;
    const keys = [...this.bitmaps.keys()]
      .filter((g) => !protectedSet.has(g) && g !== this.lastDrawnG)
      .sort((a, b) => Math.abs(b - this.curG) - Math.abs(a - this.curG));
    for (const g of keys) {
      if (this.bitmaps.size <= MAX_BITMAPS) break;
      const bmp = this.bitmaps.get(g);
      this.bitmaps.delete(g);
      try { bmp.close(); } catch (_) {}
    }
  }

  drawBitmap(g, bmp) {
    const { ctx, VW, VH, pr } = this;
    ctx.setTransform(pr, 0, 0, pr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, VW, VH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    let drawX, drawY, drawW, drawH;
    const mobile = VW < 820 && VH > VW; // same predicate as layout; refined below by caller size
    if (mobile) {
      const s = Math.min(1.9 * VW, 1.15 * VH) / 1920;
      drawW = 1920 * s;
      drawH = 1080 * s;
      drawX = (VW - drawW) / 2;
      drawY = 0.46 * VH - drawH / 2;
    } else {
      const s = Math.max(VW / 1920, VH / 1080);
      drawW = 1920 * s;
      drawH = 1080 * s;
      drawX = (VW - drawW) / 2;
      drawY = (VH - drawH) / 2;
    }
    ctx.drawImage(bmp, drawX, drawY, drawW, drawH);

    // 90 px linear fades into the hero colour at the frame's top and bottom edges.
    const fade = 90;
    if (drawY > -fade && drawY < VH) {
      const top = Math.max(0, drawY);
      const gTop = ctx.createLinearGradient(0, drawY, 0, drawY + fade);
      gTop.addColorStop(0, 'rgba(222,213,196,1)');
      gTop.addColorStop(1, 'rgba(222,213,196,0)');
      ctx.fillStyle = gTop;
      ctx.fillRect(0, Math.max(top, 0), VW, Math.max(0, Math.min(VH, drawY + fade) - Math.max(0, drawY)));
    }
    const edgeBottom = drawY + drawH;
    if (edgeBottom > 0 && edgeBottom - fade < VH) {
      const gBot = ctx.createLinearGradient(0, edgeBottom - fade, 0, edgeBottom);
      gBot.addColorStop(0, 'rgba(222,213,196,0)');
      gBot.addColorStop(1, 'rgba(222,213,196,1)');
      ctx.fillStyle = gBot;
      const y0 = Math.max(0, edgeBottom - fade);
      const y1 = Math.min(VH, edgeBottom);
      ctx.fillRect(0, y0, VW, Math.max(0, y1 - y0));
    }

    this.stats.drawn++;
    this.stats.lastDrawn = g;
    if (!this.hasFrame) {
      this.hasFrame = true;
      if (this.active) this.canvas.style.visibility = 'visible';
    }
    if (!this.firstNotified) {
      this.firstNotified = true;
      this.onFirstFrame();
    }
    this.onStatus({ ...this.stats });
  }

  /* ------------------------------------------------------- 25 fps fallback */

  async runFallback() {
    this.stats.mode = 'fallback';
    await this.captureClipWithVideo(CLIP_A_25, 'A');
    await this.captureClipWithVideo(CLIP_B_25, 'B');
    this.clipDone = { A: true, B: true };
  }

  /**
   * Plays the 25 fps clip muted at 2x, captures frames via rVFC into 1440x810
   * JPEG blobs, then seeks to fill any frames playback skipped.
   */
  captureClipWithVideo(url, clip) {
    return new Promise((resolve, reject) => {
      const total = 130;
      const fps = 25;
      this.totals[clip] = total;
      this.meta[clip] = true;
      const video = document.createElement('video');
      video.crossOrigin = 'anonymous';
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
      document.body.appendChild(video);
      const seen = new Uint8Array(total);
      let finished = false;
      const cleanup = () => {
        try { video.pause(); } catch (_) {}
        video.removeAttribute('src');
        video.load();
        video.remove();
      };
      const fail = (err) => {
        if (finished) return;
        finished = true;
        cleanup();
        reject(err);
      };
      const captureAt = async (index) => {
        const c = new OffscreenCanvas(1440, 810);
        const cx = c.getContext('2d', { willReadFrequently: true });
        cx.drawImage(video, 0, 0, 1440, 810);
        const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
        if (!this.blobs[clip][index]) this.acceptFrame(clip, index, blob);
      };
      const markSeen = (mediaTime) => {
        const idx = clamp(Math.round(mediaTime * fps), 0, total - 1);
        if (!seen[idx] && !this.blobs[clip][idx]) {
          seen[idx] = 1;
          captureAt(idx).catch((e) => console.warn('[KALAPA] fallback capture', e));
        }
      };
      const onFrame = (_now, meta) => {
        if (finished) return;
        markSeen(meta.mediaTime || video.currentTime);
        if (!video.ended) video.requestVideoFrameCallback(onFrame);
      };

      video.addEventListener('loadeddata', async () => {
        try {
          video.playbackRate = 2;
          await video.play();
          video.requestVideoFrameCallback(onFrame);
        } catch (err) {
          fail(err);
        }
      });
      video.addEventListener('ended', async () => {
        if (finished) return;
        try {
          video.pause();
          // Brief settle so rVFC callbacks queued for the last presented frame run.
          await new Promise((r) => setTimeout(r, 120));
          // Fill any gaps by seeking to the frame's timestamp.
          for (let idx = 0; idx < total; idx++) {
            if (this.blobs[clip][idx]) continue;
            const target = Math.min(Math.max(0, video.duration - 0.02), idx / fps + 0.002);
            await new Promise((res) => {
              let done = false;
              const onSeeked = () => {
                if (done) return;
                done = true;
                video.removeEventListener('seeked', onSeeked);
                res();
              };
              video.addEventListener('seeked', onSeeked);
              video.currentTime = target;
              setTimeout(() => {
                if (done) return;
                done = true;
                video.removeEventListener('seeked', onSeeked);
                res();
              }, 1500);
            });
            await captureAt(idx);
          }
          if (finished) return;
          finished = true;
          cleanup();
          resolve();
        } catch (err) {
          fail(err);
        }
      });
      video.addEventListener('error', () => fail(new Error(`fallback video error (${clip})`)));
      video.src = url;
    });
  }
}
