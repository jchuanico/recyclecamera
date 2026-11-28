import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../server.mjs';
import { startFakeCamera, makeScene } from './fake-camera.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000, step = 100) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('Timed out waiting'); await sleep(step); }
}

test('end to end: sign in, add camera, live view, motion alert, pause, offline and back online', { timeout: 90000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'camdash-'));
  const frames = await makeScene({ seconds: 2 }), motionFrames = await makeScene({ seconds: 2, person: true });
  let cam = await startFakeCamera({ auth: 'digest', model: 'DCS-932L', frames, motionFrames });
  const camPort = cam.port;
  const sent = [];
  const fetchImpl = async (url, opts) => { sent.push({ url, ...opts }); return { ok: true, status: 200 }; };
  const app = await createApp({ dataDir: dir, log: { warn() {}, error() {} }, fetchImpl, motionIntervalMs: 150, offlineAfterMs: 1500, offlineAlertDelayMs: 500, recordPreMs: 1000, recordPostMs: 800 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  let cookie = '';
  const call = async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null), res };
  };
  try {
    // locked until signed in
    assert.equal((await call('/api/state')).status, 401);
    assert.equal((await call('/api/login', { method: 'POST', body: { password: 'nope' } })).status, 401);
    const login = await call('/api/login', { method: 'POST', body: { password: app.firstRunPassword } });
    assert.equal(login.status, 200);
    cookie = login.res.headers.get('set-cookie').split(';')[0];
    const cfg = JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8'));
    assert.ok(!JSON.stringify(cfg).includes(app.firstRunPassword), 'password stored hashed');
    if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(dir, 'config.json'))).mode & 0o077, 0, 'config is private');

    // wrong camera password is explained
    const bad = await call('/api/cameras', { method: 'POST', body: { host: `127.0.0.1:${camPort}`, user: 'admin', pass: 'x' } });
    assert.equal(bad.status, 401); assert.equal(bad.body.code, 'AUTH');

    // phone alerts
    await call('/api/settings', { method: 'POST', body: { publicUrl: 'http://192.168.1.20:8080', alerts: { ntfy: { topic: 'cams-test' }, cooldownSec: 5 } } });
    assert.equal((await call('/api/test-alert', { method: 'POST', body: {} })).status, 200);
    assert.equal(sent.pop().url, 'https://ntfy.sh/cams-test');

    const add = await call('/api/cameras', { method: 'POST', body: { name: 'Garage', host: `127.0.0.1:${camPort}`, user: 'admin', pass: 'secret' } });
    assert.equal(add.status, 200, JSON.stringify(add.body));
    const id = add.body.camera.id;
    assert.equal(add.body.camera.model, 'DCS-932L');
    assert.equal(add.body.camera.pass, undefined, 'camera password never sent to the browser');
    await until(async () => (await call('/api/state')).body.cameras[0].status === 'online');

    // live view relays MJPEG frames to the browser
    const frameCount = await new Promise((resolve, reject) => {
      http.get(`${base}/api/cameras/${id}/stream`, { headers: { Cookie: cookie } }, (res) => {
        assert.match(res.headers['content-type'], /multipart\/x-mixed-replace/);
        let n = 0; res.on('data', (c) => { n += (c.toString('latin1').match(/--camframe/g) || []).length; if (n >= 3) { res.destroy(); resolve(n); } });
      }).on('error', reject);
    });
    assert.ok(frameCount >= 3);
    const snap = await fetch(`${base}/api/cameras/${id}/snapshot.jpg`, { headers: { Cookie: cookie } });
    assert.equal(snap.headers.get('content-type'), 'image/jpeg');
    assert.equal(app.cams.get(id).viewers.size <= 1, true);

    // no false alarm while nothing moves
    await sleep(1500);
    assert.equal((await call('/api/events')).body.events.length, 0);

    // someone walks in -> event with snapshot + phone alert carrying the image
    cam.motion(true);
    const ev = await until(async () => (await call('/api/events')).body.events.find((e) => e.type === 'motion'));
    assert.equal(ev.cameraName, 'Garage'); assert.equal(ev.image, true);
    const img = await fetch(`${base}/api/events/${ev.id}.jpg`, { headers: { Cookie: cookie } });
    assert.equal(img.status, 200);
    const push = await until(() => sent.find((s) => s.method === 'PUT'));
    assert.equal(push.headers.Title, 'Motion: Garage');
    assert.equal(push.headers.Click, `http://192.168.1.20:8080/#event=${ev.id}`);
    assert.ok(Buffer.isBuffer(push.body));
    cam.motion(false);

    // ...and a video clip of it, playable (and seekable) in the browser
    const withClip = await until(async () => (await call('/api/events')).body.events.find((e) => e.id === ev.id && e.clip));
    assert.ok(withClip.clipBytes > 0 && withClip.clipSeconds >= 1, JSON.stringify(withClip));
    assert.equal(withClip.recording, undefined);
    const part = await fetch(`${base}/api/events/${ev.id}.mp4`, { headers: { Cookie: cookie, Range: 'bytes=0-99' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 0-99/${withClip.clipBytes}`);
    assert.equal(Buffer.from(await part.arrayBuffer()).subarray(4, 8).toString(), 'ftyp', 'a real MP4');
    assert.equal((await fetch(`${base}/api/events/${ev.id}.mp4`)).status, 401, 'clips need sign-in');
    assert.equal((await call('/api/state')).body.clips.count, 1);

    // paused: motion is still recorded, but the phone stays quiet
    assert.equal((await call('/api/settings', { method: 'POST', body: { armed: false } })).body.armed, false);
    sent.length = 0;
    await sleep(5200);
    cam.motion(true);
    await until(async () => (await call('/api/events')).body.events.filter((e) => e.type === 'motion').length >= 2);
    await sleep(300);
    assert.equal(sent.length, 0);
    cam.motion(false);

    // camera loses power -> offline alert; comes back -> back-online alert
    await cam.close();
    const off = await until(async () => (await call('/api/events')).body.events.find((e) => e.type === 'offline'));
    assert.equal(off.cameraName, 'Garage');
    assert.ok(sent.find((s) => /Offline/.test(s.headers.Title)));
    cam = await startFakeCamera({ auth: 'digest', model: 'DCS-932L', frames, motionFrames, port: camPort });
    await until(async () => (await call('/api/events')).body.events.find((e) => e.type === 'online'), 40000, 250);
    assert.ok(sent.find((s) => /Back online/.test(s.headers.Title)));

    // settings survive a restart; edits keep the camera password
    const patched = await call(`/api/cameras/${id}`, { method: 'PATCH', body: { name: 'Garage side', sensitivity: 8, pass: '' } });
    assert.equal(patched.body.camera.name, 'Garage side');
    const saved = JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(saved.cameras[0].pass, 'secret'); assert.equal(saved.cameras[0].sensitivity, 8);

    // changing the dashboard password signs out old sessions
    const oldCookie = cookie;
    const pw = await call('/api/settings', { method: 'POST', body: { currentPassword: app.firstRunPassword, newPassword: 'new-password-123' } });
    assert.equal(pw.status, 200);
    cookie = oldCookie;
    assert.equal((await call('/api/state')).status, 401);

    // static UI is served with a strict CSP
    const page = await fetch(base + '/');
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  } finally {
    await app.close(); await cam.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
