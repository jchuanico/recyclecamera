import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { parseRtspUrl, rtspUrl, redact, detectRtsp } from '../lib/rtsp.mjs';
import { detect } from '../lib/dlink.mjs';
import { discover } from '../lib/discover.mjs';
import { createApp } from '../server.mjs';
import { startFakeRtsp, h264Scene } from './fake-rtsp.mjs';

const still = await h264Scene({ seconds: 2 });
const moving = await h264Scene({ seconds: 2, person: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000, step = 150) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('Timed out waiting'); await sleep(step); }
}
const CLOSED = 9; // nothing listens here: an RTSP-only camera with no web page

test('rtsp:// addresses are parsed, built and kept out of logs', () => {
  const r = parseRtspUrl('rtsp://admin:p%40ss@192.168.1.40:8554/cam/realmonitor?channel=1&subtype=1');
  assert.deepEqual(r, { host: '192.168.1.40', rtspPort: 8554, rtspPath: '/cam/realmonitor?channel=1&subtype=1', user: 'admin', pass: 'p@ss' });
  assert.equal(parseRtspUrl('192.168.1.40'), null);
  assert.equal(parseRtspUrl('rtsp://10.0.0.5/stream1').rtspPort, 554);
  assert.equal(rtspUrl({ host: 'h', rtspPath: '/s', user: 'a b', pass: 'x:y' }), 'rtsp://a%20b:x%3Ay@h:554/s');
  assert.equal(redact('Error opening rtsp://admin:hunter2@10.0.0.5:554/s'), 'Error opening rtsp://10.0.0.5:554/s');
});

test('finds the right stream address on an RTSP-only camera (Amcrest style) and plays it', async () => {
  const cam = await startFakeRtsp({ path: '/cam/realmonitor?channel=1&subtype=1', still, moving });
  try {
    const r = await detect({ host: '127.0.0.1', port: CLOSED, rtspPort: cam.port, user: 'admin', pass: 'secret' });
    assert.equal(r.rtspPath, '/cam/realmonitor?channel=1&subtype=1');
    assert.equal(r.brand, 'Amcrest / Dahua');
    assert.equal(r.preview[0], 0xff, 'decoded a real frame');
    await assert.rejects(detect({ host: '127.0.0.1', port: CLOSED, rtspPort: cam.port, user: 'admin', pass: 'wrong' }), { code: 'AUTH' });
    await assert.rejects(detect({ host: '127.0.0.1', port: CLOSED, rtspPort: cam.port, rtspPath: '/nope', user: 'admin', pass: 'secret' }), { code: 'NOVIDEO' });
    assert.equal(await detectRtsp({ host: '127.0.0.1', rtspPort: CLOSED }), null, 'closed RTSP port is skipped quickly');
  } finally { await cam.close(); }
});

test('nothing at the address gives a plain-language error', async () => {
  await assert.rejects(detect({ host: '127.0.0.1', port: CLOSED, rtspPort: CLOSED, user: 'admin', pass: '' }), { code: 'UNREACHABLE' });
});

test('network scan lists cameras that only have an RTSP port open', async () => {
  const cam = await startFakeRtsp({ still, moving });
  try {
    const found = await discover({ hosts: ['127.0.0.1'], ports: [CLOSED], rtspPorts: [cam.port], useSsdp: false });
    assert.equal(found.length, 1); assert.equal(found[0].rtsp, true);
  } finally { await cam.close(); }
});

test('end to end: paste an rtsp:// address, watch it live, get a motion clip, survive a restart', { timeout: 90000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'camdash-rtsp-'));
  let cam = await startFakeRtsp({ still, moving });
  const camPort = cam.port;
  const sent = [];
  const app = await createApp({ dataDir: dir, log: { warn() {}, error() {} }, fetchImpl: async (url, o) => { sent.push({ url, ...o }); return { ok: true, status: 200 }; },
    motionIntervalMs: 150, offlineAfterMs: 5000, offlineAlertDelayMs: 300, recordPreMs: 1000, recordPostMs: 800 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  let cookie = '';
  const call = async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null), res };
  };
  try {
    const login = await call('/api/login', { method: 'POST', body: { password: app.firstRunPassword } });
    cookie = login.res.headers.get('set-cookie').split(';')[0];
    await call('/api/settings', { method: 'POST', body: { alerts: { ntfy: { topic: 'cams-test' } } } });

    const add = await call('/api/cameras', { method: 'POST', body: { name: 'Porch', host: `rtsp://admin:secret@127.0.0.1:${camPort}/h264Preview_01_sub`, user: '', pass: '' } });
    assert.equal(add.status, 200, JSON.stringify(add.body));
    const id = add.body.camera.id;
    assert.equal(add.body.camera.rtspPath, '/h264Preview_01_sub');
    assert.equal(add.body.camera.user, 'admin');
    const saved = JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8')).cameras[0];
    assert.equal(saved.pass, 'secret'); assert.ok(!saved.rtspPath.includes('secret'), 'no password inside the stored path');
    await until(async () => (await call('/api/state')).body.cameras[0].status === 'online');

    // live view in the browser is the usual MJPEG relay
    const n = await new Promise((resolve, reject) => {
      http.get(`${base}/api/cameras/${id}/stream`, { headers: { Cookie: cookie } }, (res) => {
        let k = 0; res.on('data', (c) => { k += (c.toString('latin1').match(/--camframe/g) || []).length; if (k >= 3) { res.destroy(); resolve(k); } });
      }).on('error', reject);
    });
    assert.ok(n >= 3);

    await sleep(1500);
    { const evs = (await call('/api/events')).body.events; assert.equal(evs.length, 0, 'no false alarm: ' + JSON.stringify(evs.map((e) => [e.type, e.score]))); }
    cam.motion(true);
    const ev = await until(async () => (await call('/api/events')).body.events.find((e) => e.type === 'motion'));
    assert.ok(await until(() => sent.find((s) => s.method === 'PUT')), 'phone alert with snapshot');
    cam.motion(false);
    const clip = await until(async () => (await call('/api/events')).body.events.find((e) => e.id === ev.id && e.clip));
    assert.ok(clip.clipBytes > 0);

    // camera reboots: offline, then back by itself
    await cam.close();
    await until(async () => (await call('/api/events')).body.events.find((e) => e.type === 'offline'));
    cam = await startFakeRtsp({ still, moving, port: camPort });
    await until(async () => (await call('/api/events')).body.events.find((e) => e.type === 'online'), 40000, 250);
  } finally {
    await app.close(); await cam.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
