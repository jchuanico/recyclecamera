// One connected camera: keeps a single connection to it and fans frames out to viewers and motion detection.
import { EventEmitter } from 'node:events';
import { CamClient, readBody } from './http-auth.mjs';
import { MjpegParser } from './mjpeg.mjs';
import { readRtsp } from './rtsp.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Camera extends EventEmitter {
  constructor(cfg, { offlineAfterMs = 20000, pollMs = 500, ffmpeg = 'ffmpeg' } = {}) {
    super();
    this.cfg = cfg; this.offlineAfterMs = offlineAfterMs; this.pollMs = pollMs; this.ffmpeg = ffmpeg;
    this.client = new CamClient(cfg);
    this.status = 'connecting'; this.error = '';
    this.lastFrame = null; this.lastFrameAt = 0; this.startedAt = 0;
    this.viewers = new Set(); this.stopped = true; this.backoff = 1000;
    this.frames = 0; this.fps = 0;
  }

  get id() { return this.cfg.id; }

  start() {
    if (!this.stopped) return;
    this.stopped = false; this.startedAt = Date.now();
    this.watch = setInterval(() => this.check(), 1000);
    this.run();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.watch);
    this.res?.destroy();
    this.proc?.kill('SIGKILL');
    for (const v of this.viewers) v.end();
    this.viewers.clear();
  }

  setStatus(status, error = '') {
    if (status === this.status && error === this.error) return;
    this.status = status; this.error = error;
    this.emit('status', status, error);
  }

  check() {
    this.fps = this.frames; this.frames = 0;
    const since = this.lastFrameAt || this.startedAt;
    if (this.status !== 'auth' && this.status !== 'offline' && Date.now() - since > this.offlineAfterMs) {
      this.setStatus('offline', this.error || 'No picture from the camera');
    }
  }

  onFrame(jpeg) {
    this.lastFrame = jpeg; this.lastFrameAt = Date.now(); this.frames++;
    this.backoff = 1000;
    if (this.status !== 'online') this.setStatus('online');
    this.emit('frame', jpeg);
    for (const v of this.viewers) v.send(jpeg);
  }

  async run() {
    while (!this.stopped) {
      try {
        if (this.cfg.rtspPath) await this.runRtsp();
        else if (this.cfg.streamPath && !this.streamBroken) await this.runStream();
        else await this.runPoll();
      } catch (e) {
        if (this.stopped) break;
        if (e.code === 'AUTH') this.setStatus('auth', 'Wrong username or password');
        else this.error = e.message || String(e);
      }
      if (this.stopped) break;
      await sleep(this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30000);
    }
  }

  async runStream() {
    const res = await this.client.get(this.cfg.streamPath, { timeout: 10000 });
    if (res.statusCode !== 200 || !/multipart/i.test(res.headers['content-type'] || '')) {
      res.resume();
      if (this.cfg.snapshotPath) this.streamBroken = true;
      throw new Error(`Stream returned HTTP ${res.statusCode}`);
    }
    this.res = res;
    const parser = new MjpegParser((f) => this.onFrame(f));
    await new Promise((resolve) => {
      res.on('data', (c) => parser.push(c));
      res.on('error', resolve);
      res.on('close', resolve);
      res.on('end', resolve);
    });
    this.res = null;
    throw new Error('Stream disconnected');
  }

  async runRtsp() {
    const { proc, done } = readRtsp(this.cfg, (f) => this.onFrame(f), { bin: this.ffmpeg });
    this.proc = proc;
    // ffmpeg can hang on a dead connection without exiting; restart it if pictures stop.
    const started = Date.now();
    const watch = setInterval(() => {
      if (Date.now() - Math.max(this.lastFrameAt, started) > Math.max(15000, this.offlineAfterMs)) proc.kill('SIGKILL');
    }, 2000);
    const err = await done;
    clearInterval(watch);
    this.proc = null;
    if (this.stopped) return;
    if (/401|unauthori[sz]ed/i.test(err)) throw Object.assign(new Error('Wrong username or password'), { code: 'AUTH' });
    throw new Error(err.split('\n').pop() || 'RTSP stream stopped');
  }

  async runPoll() {
    if (!this.cfg.snapshotPath) throw new Error('No video address configured');
    while (!this.stopped) {
      const t0 = Date.now();
      const res = await this.client.get(this.cfg.snapshotPath, { timeout: 5000 });
      if (res.statusCode !== 200) { res.resume(); throw new Error(`Snapshot returned HTTP ${res.statusCode}`); }
      const img = await readBody(res);
      if (img[0] === 0xff && img[1] === 0xd8) this.onFrame(img);
      await sleep(Math.max(0, this.pollMs - (Date.now() - t0)));
    }
  }

  /** Attach an HTTP response as a live MJPEG viewer. */
  addViewer(res) {
    const boundary = 'camframe';
    res.writeHead(200, {
      'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}`,
      'Cache-Control': 'no-store', Connection: 'close', 'X-Content-Type-Options': 'nosniff',
    });
    const viewer = {
      send(jpeg) {
        if (res.writableLength > 2 * 1024 * 1024) return; // slow client: drop frames
        res.write(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
        res.write(jpeg); res.write('\r\n');
      },
      end() { res.end(); },
    };
    this.viewers.add(viewer);
    if (this.lastFrame) viewer.send(this.lastFrame);
    res.on('close', () => this.viewers.delete(viewer));
  }
}
