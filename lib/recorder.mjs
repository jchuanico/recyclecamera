// Motion video clips: keeps the last few seconds of frames in memory, and on motion pipes them (and what follows)
// through ffmpeg into an H.264 .mp4 that browsers and phones can play.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';

export class Recorder {
  /**
   * cam: an EventEmitter that emits 'frame' (JPEG Buffer).
   * preMs: how much video before the motion to keep. postMs: keep recording this long after the last motion.
   */
  constructor(cam, { bin = 'ffmpeg', preMs = 5000, postMs = 10000, maxMs = 120000, log = console } = {}) {
    this.cam = cam; this.bin = bin; this.preMs = preMs; this.postMs = postMs; this.maxMs = maxMs; this.log = log;
    this.buffer = []; // [{ t, jpeg }] for the pre-roll
    this.active = null;
    this.onFrame = (jpeg) => this.frame(jpeg);
    cam.on('frame', this.onFrame);
  }

  get recording() { return !!this.active; }

  frame(jpeg, t = Date.now()) {
    this.buffer.push({ t, jpeg });
    while (this.buffer.length && t - this.buffer[0].t > this.preMs) this.buffer.shift();
    const a = this.active;
    if (!a) return;
    a.write(jpeg);
    if (t - a.lastMotion > this.postMs || t - a.started > this.maxMs) this.finish();
  }

  /** Frames per second the camera is delivering, from the pre-roll buffer. */
  fps() {
    const b = this.buffer;
    if (b.length < 2) return 5;
    const span = (b[b.length - 1].t - b[0].t) / 1000;
    return Math.min(30, Math.max(1, Math.round((b.length - 1) / (span || 1))));
  }

  /** Start a clip at `file`, or extend the one in progress. Resolves (when the clip is finished) to { file, seconds } or null. */
  motion(file, t = Date.now()) {
    if (this.active) { this.active.lastMotion = t; return null; }
    const fps = this.fps();
    const p = spawn(this.bin, ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(fps), '-i', 'pipe:0',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-movflags', '+faststart', '-y', file], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (c) => { if (err.length < 2000) err += c; });
    p.stdin.on('error', () => {});
    let frames = 0;
    const a = this.active = {
      file, started: t, lastMotion: t,
      write: (jpeg) => { if (p.stdin.writable) { p.stdin.write(jpeg); frames++; } },
      done: null,
    };
    a.done = new Promise((resolve) => {
      p.on('error', (e) => { this.log.warn?.(`Recording failed: ${e.message}`); resolve(null); });
      p.on('close', async (code) => {
        if (code === 0 && frames > 0) return resolve({ file, seconds: Math.round(frames / fps) });
        if (err) this.log.warn?.(`Recording failed: ${err.trim().split('\n').pop()}`);
        await fs.rm(file, { force: true }).catch(() => {});
        resolve(null);
      });
    });
    a.close = () => p.stdin.end();
    for (const f of this.buffer) a.write(f.jpeg);
    return a.done;
  }

  finish() {
    const a = this.active;
    if (!a) return;
    this.active = null;
    a.close();
  }

  stop() {
    this.cam.off('frame', this.onFrame);
    this.finish();
    this.buffer = [];
  }
}
