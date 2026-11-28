// Motion detection: decode a JPEG to a tiny greyscale frame with ffmpeg, compare to a running background.
import { spawn, spawnSync } from 'node:child_process';

export const W = 64, H = 48;

export function hasFfmpeg(bin = 'ffmpeg') {
  try { return spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0; } catch { return false; }
}

export function decodeGray(jpeg, { bin = 'ffmpeg', w = W, h = H } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0',
      '-vf', `scale=${w}:${h},format=gray`, '-frames:v', '1', '-f', 'rawvideo', 'pipe:1']);
    const out = [];
    const timer = setTimeout(() => p.kill('SIGKILL'), 5000);
    p.stdout.on('data', (c) => out.push(c));
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', () => {
      clearTimeout(timer);
      const b = Buffer.concat(out);
      b.length === w * h ? resolve(b) : reject(new Error('Could not decode frame'));
    });
    p.stdin.on('error', () => {});
    p.stdin.end(jpeg);
  });
}

// Fraction of the picture that must change, by sensitivity 1 (least) .. 10 (most).
const LEVELS = [0.15, 0.1, 0.07, 0.05, 0.035, 0.025, 0.018, 0.012, 0.008, 0.005];
export const thresholdFor = (s) => LEVELS[Math.min(10, Math.max(1, Math.round(s || 5))) - 1];

export class MotionDetector {
  constructor({ sensitivity = 5, pixelDelta = 25, confirmFrames = 2, warmup = 3 } = {}) {
    this.sensitivity = sensitivity; this.pixelDelta = pixelDelta;
    this.confirmFrames = confirmFrames; this.warmup = warmup;
    this.bg = null; this.seen = 0; this.hits = 0;
  }

  /** gray: Buffer of W*H bytes. Returns { score, motion, lighting }. */
  feed(gray) {
    const n = gray.length;
    if (!this.bg || this.bg.length !== n) { this.bg = Float32Array.from(gray); this.seen = 1; return { score: 0, motion: false, lighting: false }; }
    let changed = 0;
    for (let i = 0; i < n; i++) if (Math.abs(gray[i] - this.bg[i]) > this.pixelDelta) changed++;
    const score = changed / n;
    this.seen++;
    // Night-vision switch or lights on/off: most of the picture changes at once. Re-learn, don't alert.
    if (score > 0.7) { this.bg = Float32Array.from(gray); this.hits = 0; return { score, motion: false, lighting: true }; }
    const rate = score > thresholdFor(this.sensitivity) ? 0.02 : 0.15;
    for (let i = 0; i < n; i++) this.bg[i] += (gray[i] - this.bg[i]) * rate;
    if (this.seen <= this.warmup) return { score, motion: false, lighting: false };
    this.hits = score > thresholdFor(this.sensitivity) ? this.hits + 1 : 0;
    return { score, motion: this.hits >= this.confirmFrames, lighting: false };
  }
}
