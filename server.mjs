#!/usr/bin/env node
// Camera Dashboard: live view, motion alerts and phone notifications for old D-Link cameras.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Config, CAMERA_DEFAULTS, newPassword } from './lib/config.mjs';
import { Camera } from './lib/camera.mjs';
import { detect, hasPanTilt, panTilt } from './lib/dlink.mjs';
import { parseRtspUrl } from './lib/rtsp.mjs';
import { discover } from './lib/discover.mjs';
import { EventStore } from './lib/events.mjs';
import { MotionDetector, decodeGray, hasFfmpeg } from './lib/motion.mjs';
import { sendAll } from './lib/alerts.mjs';
import { Recorder } from './lib/recorder.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, 'public');
const STATIC = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css', '/icon.svg': 'icon.svg' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const COOKIE = 'camdash';
const SESSION_DAYS = 30;

export async function createApp({ dataDir = path.join(HERE, 'data'), log = console, fetchImpl = fetch, ffmpeg = 'ffmpeg', motionIntervalMs = 500, offlineAfterMs = 20000, offlineAlertDelayMs = 60000, recordPreMs = 5000, recordPostMs = 10000 } = {}) {
  const config = await new Config(dataDir).load();
  const store = new EventStore(dataDir);
  await store.init();
  let firstRunPassword = null;
  if (!config.data.auth) {
    firstRunPassword = process.env.DASHBOARD_PASSWORD || newPassword();
    config.setPassword(firstRunPassword);
    await config.save();
  }
  const motionOk = hasFfmpeg(ffmpeg);
  const cams = new Map();
  const clients = new Set();
  const failedLogins = new Map();

  const broadcast = (msg) => { const s = `data: ${JSON.stringify(msg)}\n\n`; for (const c of clients) c.write(s); };
  const C = () => config.data;
  const link = (p = '') => (C().publicUrl ? C().publicUrl.replace(/\/+$/, '') + p : undefined);

  function publicCam(cam) {
    const { pass, ...cfg } = cam.cfg;
    return { ...cfg, hasPassword: !!pass, ptz: hasPanTilt(cfg.model), status: cam.status, error: cam.error, fps: cam.fps, lastFrameAt: cam.lastFrameAt || null, lastMotionAt: cam.lastMotionAt || null, motionScore: cam.motionScore ?? null };
  }

  async function alert(cam, type, title, message, image, ev) {
    if (type === 'motion' && (!C().armed || !C().alerts.motion || !cam.cfg.alerts)) return;
    if (type !== 'motion' && !C().alerts.offline) return;
    const tags = { motion: ['rotating_light'], offline: ['warning'], online: ['white_check_mark'] }[type];
    await sendAll(C().alerts, {
      type, title, message, image, tags, priority: type === 'motion' ? 4 : 3,
      camera: cam.cfg.name, time: new Date().toISOString(),
      click: link(ev ? `/#event=${ev.id}` : '/'), snapshotUrl: ev?.image ? link(`/api/events/${ev.id}.jpg`) : undefined,
    }, { fetchImpl, log });
  }

  function attachMotion(cam) {
    cam.detector = new MotionDetector({ sensitivity: cam.cfg.sensitivity });
    let busy = false, last = 0;
    cam.on('frame', (jpeg) => {
      if (!motionOk || !cam.cfg.motion || busy || Date.now() - last < motionIntervalMs) return;
      if (Date.now() < (cam.ignoreMotionUntil || 0)) { cam.detector.bg = null; return; } // camera is being moved
      busy = true; last = Date.now();
      decodeGray(jpeg, { bin: ffmpeg }).then(async (gray) => {
        cam.detector.sensitivity = cam.cfg.sensitivity;
        const r = cam.detector.feed(gray);
        cam.motionScore = r.score;
        if (!r.motion) return;
        const now = Date.now();
        const fresh = now - (cam.lastMotionAt || 0) > C().alerts.cooldownSec * 1000;
        cam.lastMotionAt = now;
        broadcast({ type: 'motion', cameraId: cam.id, score: r.score });
        const rec = cam.cfg.record ? cam.recorder : null;
        if (rec?.recording) { rec.motion(); return; } // the clip in progress keeps going
        if (!fresh && !rec) return;
        // With recording on, every new clip gets its own Activity entry; phone alerts still respect the cooldown.
        const ev = await store.add({ type: 'motion', cameraId: cam.id, cameraName: cam.cfg.name, message: 'Motion detected', score: r.score, image: jpeg });
        if (rec) { store.update(ev.id, { recording: true }); record(rec, ev); }
        broadcast({ type: 'event', event: ev });
        if (!fresh) return;
        broadcast({ type: 'camera', camera: publicCam(cam) });
        await alert(cam, 'motion', `Motion: ${cam.cfg.name}`, `Motion detected on ${cam.cfg.name} at ${new Date().toLocaleTimeString()}`, jpeg, ev);
      }).catch((e) => log.warn?.(`Motion check failed for ${cam.cfg.name}: ${e.message}`)).finally(() => { busy = false; });
    });
  }

  function record(rec, ev) {
    const done = rec.motion(store.clipPath(ev.id));
    done?.then(async (clip) => {
      if (!store.get(ev.id)) return; // deleted while recording
      let fields = { recording: undefined };
      if (clip) {
        const { size } = await fs.stat(clip.file).catch(() => ({ size: 0 }));
        if (size) fields = { ...fields, clip: true, clipBytes: size, clipSeconds: clip.seconds };
      }
      broadcast({ type: 'event-updated', event: store.update(ev.id, fields) });
      for (const e of await store.capClips(C().clipsMaxGB * 1024 ** 3)) broadcast({ type: 'event-updated', event: e });
    }).catch((e) => log.warn?.(`Saving clip failed: ${e.message}`));
  }

  function attachStatus(cam) {
    cam.on('status', (status) => {
      broadcast({ type: 'camera', camera: publicCam(cam) });
      clearTimeout(cam.offlineTimer);
      if (status === 'offline') {
        // Only alert if it stays down, so a brief Wi-Fi blip doesn't buzz your phone.
        cam.offlineTimer = setTimeout(async () => {
          if (cam.status !== 'offline' || cam.stopped) return;
          cam.offlineAlerted = true;
          const ev = await store.add({ type: 'offline', cameraId: cam.id, cameraName: cam.cfg.name, message: 'Camera went offline' });
          broadcast({ type: 'event', event: ev });
          await alert(cam, 'offline', `Offline: ${cam.cfg.name}`, `${cam.cfg.name} (${cam.cfg.host}) stopped sending video.`, null, ev);
        }, offlineAlertDelayMs);
      } else if (status === 'online' && cam.offlineAlerted) {
        cam.offlineAlerted = false;
        store.add({ type: 'online', cameraId: cam.id, cameraName: cam.cfg.name, message: 'Camera is back online' }).then(async (ev) => {
          broadcast({ type: 'event', event: ev });
          await alert(cam, 'online', `Back online: ${cam.cfg.name}`, `${cam.cfg.name} is sending video again.`, null, ev);
        });
      }
    });
  }

  function startCam(cfg) {
    const cam = new Camera(cfg, { offlineAfterMs, ffmpeg });
    attachStatus(cam); attachMotion(cam);
    if (motionOk) cam.recorder = new Recorder(cam, { bin: ffmpeg, log, preMs: recordPreMs, postMs: recordPostMs });
    cams.set(cfg.id, cam);
    if (cfg.enabled) cam.start();
    return cam;
  }

  function stopCam(id) {
    const cam = cams.get(id);
    if (!cam) return;
    clearTimeout(cam.offlineTimer);
    cam.recorder?.stop();
    cam.removeAllListeners(); cam.stop(); cams.delete(id);
  }

  for (const cfg of C().cameras) startCam(cfg);
  const pruneTimer = setInterval(() => store.prune(C().retentionDays).catch(() => {}), 3600000);
  store.prune(C().retentionDays).catch(() => {});
  const pingTimer = setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 25000);

  // ---- sessions (signed cookie) ----
  const sign = (exp) => crypto.createHmac('sha256', C().auth.secret).update(String(exp)).digest('base64url');
  const makeToken = () => { const exp = Date.now() + SESSION_DAYS * 86400000; return `${exp}.${sign(exp)}`; };
  function authed(req) {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(req.headers.cookie || '');
    if (!m) return false;
    const [exp, sig] = m[1].split('.');
    if (!exp || !sig || Number(exp) < Date.now()) return false;
    const good = Buffer.from(sign(exp)); const got = Buffer.from(sig);
    return good.length === got.length && crypto.timingSafeEqual(good, got);
  }

  // ---- http helpers ----
  // Serves a clip with byte-range support, which browsers need to seek and phones need to play at all.
  async function sendVideo(req, res, file) {
    let stat;
    try { stat = await fs.stat(file); } catch { return json(res, 404, { error: 'Not found' }); }
    const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' };
    const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    let start = 0, end = stat.size - 1;
    if (r && (r[1] || r[2])) {
      if (r[1]) { start = Number(r[1]); if (r[2]) end = Math.min(end, Number(r[2])); }
      else start = Math.max(0, stat.size - Number(r[2]));
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    } else res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    if (req.method === 'HEAD') return res.end();
    const fh = await fs.open(file);
    fh.createReadStream({ start, end }).on('close', () => fh.close().catch(() => {})).pipe(res);
  }

  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  async function readJson(req) {
    if (!/application\/json/.test(req.headers['content-type'] || '')) throw Object.assign(new Error('Expected JSON'), { status: 415 });
    let s = '';
    for await (const c of req) { s += c; if (s.length > 100000) throw Object.assign(new Error('Too large'), { status: 413 }); }
    try { return JSON.parse(s || '{}'); } catch { throw Object.assign(new Error('Bad JSON'), { status: 400 }); }
  }
  const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);

  function state() {
    const a = C().alerts;
    return {
      armed: C().armed, motionAvailable: motionOk,
      clips: store.events.reduce((t, e) => (e.clip ? { count: t.count + 1, bytes: t.bytes + (e.clipBytes || 0) } : t), { count: 0, bytes: 0 }),
      cameras: C().cameras.map((c) => publicCam(cams.get(c.id))),
      settings: { publicUrl: C().publicUrl, retentionDays: C().retentionDays, clipsMaxGB: C().clipsMaxGB, alerts: { motion: a.motion, offline: a.offline, cooldownSec: a.cooldownSec, webhook: a.webhook, ntfy: { server: a.ntfy.server, topic: a.ntfy.topic, hasToken: !!a.ntfy.token } } },
      suggestedUrl: guessUrl(),
    };
  }
  let port = 0;
  const guessUrl = () => {
    const ip = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
    return ip && port ? `http://${ip}:${port}` : '';
  };

  function cleanCamera(body, base = {}) {
    const out = { ...base };
    for (const k of ['name', 'host', 'user', 'streamPath', 'snapshotPath', 'rtspPath']) if (str(body[k], 500) !== undefined) out[k] = str(body[k], 500);
    if (typeof body.pass === 'string') out.pass = body.pass.slice(0, 200);
    if (body.port != null) out.port = Math.min(65535, Math.max(1, Number(body.port) || 80));
    if (body.sensitivity != null) out.sensitivity = Math.min(10, Math.max(1, Math.round(Number(body.sensitivity) || 5)));
    for (const k of ['enabled', 'motion', 'alerts', 'record']) if (typeof body[k] === 'boolean') out[k] = body[k];
    if (body.rtspPort != null) out.rtspPort = Math.min(65535, Math.max(1, Number(body.rtspPort) || 554));
    if (out.rtspPath && !out.rtspPath.startsWith('/')) out.rtspPath = `/${out.rtspPath}`;
    // A pasted rtsp://[user:pass@]host[:port]/path address: use exactly that stream.
    const rtsp = parseRtspUrl(out.host);
    if (rtsp) {
      out.host = rtsp.host; out.rtspPort = rtsp.rtspPort; out.rtspPath = rtsp.rtspPath;
      if (rtsp.user !== undefined) out.user = rtsp.user;
      if (rtsp.pass !== undefined) out.pass = rtsp.pass;
      if (body.port == null) out.port = base.port ?? 80;
    }
    if (out.host) out.host = out.host.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    if (out.host && /:(\d+)$/.test(out.host) && body.port == null) { out.port = Number(RegExp.$1); out.host = out.host.replace(/:\d+$/, ''); }
    return out;
  }

  async function api(req, res, url) {
    const p = url.pathname; const m = req.method;
    if (p === '/api/login' && m === 'POST') {
      const ip = req.socket.remoteAddress;
      const f = failedLogins.get(ip) || { n: 0, t: Date.now() };
      if (Date.now() - f.t > 15 * 60000) { f.n = 0; f.t = Date.now(); }
      if (f.n >= 10) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
      const body = await readJson(req);
      if (!config.checkPassword(body.password)) { f.n++; failedLogins.set(ip, f); return json(res, 401, { error: 'Wrong password' }); }
      failedLogins.delete(ip);
      res.setHeader('Set-Cookie', `${COOKIE}=${makeToken()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}`);
      return json(res, 200, { ok: true });
    }
    if (!authed(req)) return json(res, 401, { error: 'Please sign in' });
    if (p === '/api/logout' && m === 'POST') { res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0`); return json(res, 200, { ok: true }); }
    if (p === '/api/state' && m === 'GET') return json(res, 200, state());
    if (p === '/api/live' && m === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify({ type: 'hello' })}\n\n`);
      clients.add(res); req.on('close', () => clients.delete(res));
      return;
    }
    if (p === '/api/discover' && m === 'POST') return json(res, 200, { devices: await discover(), known: C().cameras.map((c) => c.host) });

    if (p === '/api/cameras' && m === 'POST') {
      const body = cleanCamera(await readJson(req), { ...CAMERA_DEFAULTS });
      if (!body.host) return json(res, 400, { error: 'Enter the camera’s IP address' });
      try {
        const found = await detect(body, { ffmpeg });
        const cfg = { ...body, id: crypto.randomBytes(5).toString('hex'), model: found.model || found.brand || '', streamPath: found.streamPath, snapshotPath: found.snapshotPath, rtspPath: found.rtspPath || '', rtspPort: found.rtspPort || body.rtspPort };
        cfg.name ||= found.model || (found.brand ? `${found.brand} camera` : `Camera ${C().cameras.length + 1}`);
        C().cameras.push(cfg); await config.save();
        const cam = startCam(cfg);
        if (found.preview) cam.onFrame(found.preview);
        broadcast({ type: 'cameras' });
        return json(res, 200, { camera: publicCam(cam) });
      } catch (e) {
        return json(res, e.code === 'AUTH' ? 401 : 422, { error: e.message, code: e.code || 'ERROR' });
      }
    }
    const cm = /^\/api\/cameras\/([\w]+)(?:\/(stream|snapshot\.jpg|move))?$/.exec(p);
    if (cm) {
      const cam = cams.get(cm[1]);
      if (!cam) return json(res, 404, { error: 'No such camera' });
      if (cm[2] === 'stream' && m === 'GET') return cam.addViewer(res);
      if (cm[2] === 'snapshot.jpg' && m === 'GET') {
        if (!cam.lastFrame) return json(res, 503, { error: 'No picture yet' });
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
        return res.end(cam.lastFrame);
      }
      if (cm[2] === 'move' && m === 'POST') {
        if (!hasPanTilt(cam.cfg.model)) return json(res, 400, { error: 'This camera model can’t pan or tilt.' });
        const body = await readJson(req);
        // The picture changes while the camera turns: that isn't motion. Ignore it until the move is over
        // (a full sweep home can take a while), then re-learn what the new view looks like.
        const degrees = body.home === true ? 180 : Math.abs(Number(body.pan) || 0) + Math.abs(Number(body.tilt) || 0);
        cam.ignoreMotionUntil = Math.max(cam.ignoreMotionUntil || 0, Date.now() + 2500 + Math.min(degrees, 360) * 40);
        try { await panTilt(cam.client, { pan: body.pan, tilt: body.tilt, home: body.home === true }); }
        catch (e) { return json(res, e.code === 'AUTH' ? 401 : 502, { error: e.message, code: e.code || 'ERROR' }); }
        return json(res, 200, { ok: true });
      }
      if (!cm[2] && m === 'PATCH') {
        const body = await readJson(req);
        const before = cam.cfg;
        const next = cleanCamera(body, before);
        if (body.pass === '' || body.pass == null) next.pass = before.pass; // blank = keep
        if (body.clearPassword === true) next.pass = '';
        const reconnect = ['host', 'port', 'user', 'pass', 'enabled', 'streamPath', 'snapshotPath', 'rtspPath', 'rtspPort'].some((k) => next[k] !== before[k]);
        const i = C().cameras.findIndex((c) => c.id === cam.id);
        C().cameras[i] = next; await config.save();
        if (reconnect) { stopCam(cam.id); startCam(next); } else cam.cfg = next;
        broadcast({ type: 'cameras' });
        return json(res, 200, { camera: publicCam(cams.get(next.id)) });
      }
      if (!cm[2] && m === 'DELETE') {
        stopCam(cam.id);
        C().cameras = C().cameras.filter((c) => c.id !== cam.id); await config.save();
        if (url.searchParams.get('events') === '1') await store.clear(cam.id);
        broadcast({ type: 'cameras' });
        return json(res, 200, { ok: true });
      }
    }
    if (p === '/api/events' && m === 'GET') {
      const q = url.searchParams;
      return json(res, 200, { events: store.list({ cameraId: q.get('camera') || undefined, type: q.get('type') || undefined, limit: q.get('limit'), before: q.get('before') || undefined }) });
    }
    if (p === '/api/events' && m === 'DELETE') { await store.clear(); broadcast({ type: 'events-cleared' }); return json(res, 200, { ok: true }); }
    const em = /^\/api\/events\/([\w-]+)\.jpg$/.exec(p);
    if (em && m === 'GET') {
      try {
        const img = await fs.readFile(store.imagePath(em[1]));
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
        return res.end(img);
      } catch { return json(res, 404, { error: 'Not found' }); }
    }
    const vm = /^\/api\/events\/([\w-]+)\.mp4$/.exec(p);
    if (vm && m === 'GET') return sendVideo(req, res, store.clipPath(vm[1]));
    if (p === '/api/settings' && m === 'POST') {
      const b = await readJson(req); const a = C().alerts;
      if (typeof b.armed === 'boolean') C().armed = b.armed;
      if (str(b.publicUrl) !== undefined) C().publicUrl = str(b.publicUrl).replace(/\/+$/, '');
      if (b.clipsMaxGB != null) C().clipsMaxGB = Math.min(2000, Math.max(1, Number(b.clipsMaxGB) || 10));
      if (b.retentionDays != null) C().retentionDays = Math.min(365, Math.max(1, Number(b.retentionDays) || 14));
      if (b.alerts) {
        if (typeof b.alerts.motion === 'boolean') a.motion = b.alerts.motion;
        if (typeof b.alerts.offline === 'boolean') a.offline = b.alerts.offline;
        if (b.alerts.cooldownSec != null) a.cooldownSec = Math.min(3600, Math.max(5, Number(b.alerts.cooldownSec) || 60));
        if (str(b.alerts.webhook, 500) !== undefined) a.webhook = str(b.alerts.webhook, 500);
        if (b.alerts.ntfy) {
          if (str(b.alerts.ntfy.server) !== undefined) a.ntfy.server = str(b.alerts.ntfy.server) || 'https://ntfy.sh';
          if (str(b.alerts.ntfy.topic) !== undefined) a.ntfy.topic = str(b.alerts.ntfy.topic).replace(/[^\w-]/g, '');
          if (typeof b.alerts.ntfy.token === 'string' && b.alerts.ntfy.token) a.ntfy.token = b.alerts.ntfy.token.trim();
          if (b.alerts.ntfy.clearToken === true) a.ntfy.token = '';
        }
      }
      if (b.newPassword != null) {
        if (!config.checkPassword(b.currentPassword)) return json(res, 403, { error: 'Current password is wrong' });
        if (String(b.newPassword).length < 8) return json(res, 400, { error: 'Use at least 8 characters' });
        config.setPassword(String(b.newPassword));
        C().auth.secret = crypto.randomBytes(32).toString('hex'); // signs everyone else out
        res.setHeader('Set-Cookie', `${COOKIE}=${makeToken()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}`);
      }
      await config.save();
      broadcast({ type: 'settings', armed: C().armed });
      return json(res, 200, state());
    }
    if (p === '/api/test-alert' && m === 'POST') {
      const a = C().alerts;
      if (!a.ntfy.topic && !a.webhook) return json(res, 400, { error: 'Set up phone notifications or a webhook first' });
      const r = await sendAll(a, { type: 'test', title: 'Camera Dashboard test', message: 'Alerts are working. You will get messages like this when a camera sees motion.', tags: ['bell'], click: link('/'), time: new Date().toISOString() }, { fetchImpl, log });
      return r.errors.length ? json(res, 502, { error: r.errors.join('; ') }) : json(res, 200, { ok: true, sent: r.sent });
    }
    return json(res, 404, { error: 'Not found' });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      const file = STATIC[url.pathname];
      if (!file || req.method !== 'GET') { res.writeHead(404); return res.end('Not found'); }
      const body = await fs.readFile(path.join(PUBLIC, file));
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)], 'Cache-Control': 'no-cache', 'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'" });
      res.end(body);
    } catch (e) {
      if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong' });
      if (!e.status) log.error?.(e);
    }
  });
  server.on('listening', () => { port = server.address().port; });

  async function close() {
    clearInterval(pruneTimer); clearInterval(pingTimer);
    for (const id of [...cams.keys()]) stopCam(id);
    for (const c of clients) c.end();
    await store.save().catch(() => {});
    await new Promise((r) => server.close(r));
    server.closeAllConnections?.();
  }

  return { server, close, cams, config, store, firstRunPassword, motionOk };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT) || 8080;
  const app = await createApp({ dataDir: process.env.DATA_DIR || path.join(HERE, 'data') });
  app.server.listen(port, process.env.HOST || '0.0.0.0', () => {
    const ips = Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
    console.log('\n  Camera Dashboard is running');
    for (const ip of ['localhost', ...ips]) console.log(`    http://${ip}:${port}`);
    if (app.firstRunPassword) console.log(`\n  First-time password: ${app.firstRunPassword}\n  (change it under Settings once you're in)`);
    if (!app.motionOk) console.log('\n  ffmpeg not found: live view works, motion alerts are off until you install ffmpeg.');
    console.log('');
  });
  const shutdown = async () => { await app.close(); process.exit(0); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
}
