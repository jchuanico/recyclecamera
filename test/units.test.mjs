import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MjpegParser } from '../lib/mjpeg.mjs';
import { detect, parseInfo, hasPanTilt, panTiltPath, panTilt } from '../lib/dlink.mjs';
import { CamClient } from '../lib/http-auth.mjs';
import { MotionDetector, decodeGray, thresholdFor } from '../lib/motion.mjs';
import { sendNtfy, sendWebhook, headerSafe } from '../lib/alerts.mjs';
import { parseChallenges } from '../lib/http-auth.mjs';
import { discover, looksLikeDlink } from '../lib/discover.mjs';
import { startFakeCamera, makeScene } from './fake-camera.mjs';

const still = await makeScene({ seconds: 2 });
const moving = await makeScene({ seconds: 2, person: true });

test('MJPEG parser splits frames, even when chunks cut through them', () => {
  const frames = [];
  const p = new MjpegParser((f) => frames.push(f));
  const stream = Buffer.concat(still.slice(0, 3).flatMap((f) => [Buffer.from(`--b\r\nContent-Type: image/jpeg\r\nContent-Length: ${f.length}\r\n\r\n`), f, Buffer.from('\r\n')]));
  for (let i = 0; i < stream.length; i += 997) p.push(stream.subarray(i, i + 997));
  assert.equal(frames.length, 3);
  assert.deepEqual(frames[1], still[1]);
});

test('MJPEG parser works without Content-Length headers', () => {
  const frames = [];
  const p = new MjpegParser((f) => frames.push(f));
  p.push(Buffer.concat([Buffer.from('--x\r\n\r\n'), still[0], Buffer.from('\r\n--x\r\n\r\n'), still[1]]));
  assert.equal(frames.length, 2);
});

test('parses D-Link info.cgi and auth challenges', () => {
  assert.equal(parseInfo('model=DCS-932L\nversion=2.18\n').model, 'DCS-932L');
  const ch = parseChallenges(['WWW-Authenticate', 'Digest realm="DCS-5020L", nonce="abc", qop="auth"', 'WWW-Authenticate', 'Basic realm="x"']);
  assert.equal(ch[0].scheme, 'digest'); assert.equal(ch[0].nonce, 'abc'); assert.equal(ch[1].scheme, 'basic');
  assert.ok(looksLikeDlink({ realm: 'DCS-930L' }));
  assert.ok(!looksLikeDlink({ server: 'nginx', body: 'router login' }));
  assert.ok(!looksLikeDlink({ body: '<div class="mastheadLinks">HP LaserJet</div>' })); // "dLink" inside a word
  assert.ok(looksLikeDlink({ body: 'D-Link Corporation' }) && looksLikeDlink({ server: 'dlink-webs' }));
});

for (const auth of ['basic', 'digest']) {
  test(`detects a camera with ${auth} login, and reports a wrong password`, async () => {
    const cam = await startFakeCamera({ auth, model: 'DCS-5020L', frames: still, motionFrames: moving });
    try {
      const r = await detect({ host: '127.0.0.1', port: cam.port, user: 'admin', pass: 'secret' });
      assert.equal(r.model, 'DCS-5020L');
      assert.equal(r.streamPath, '/video/mjpg.cgi');
      assert.equal(r.snapshotPath, '/image/jpeg.cgi');
      assert.equal(r.preview[0], 0xff);
      await assert.rejects(detect({ host: '127.0.0.1', port: cam.port, user: 'admin', pass: 'wrong' }), { code: 'AUTH' });
    } finally { await cam.close(); }
  });
}

test('falls back to snapshots when a camera has no MJPEG stream', async () => {
  const cam = await startFakeCamera({ mjpeg: false, frames: still, motionFrames: moving });
  try {
    const r = await detect({ host: '127.0.0.1', port: cam.port, user: 'admin', pass: 'secret' });
    assert.equal(r.streamPath, ''); assert.equal(r.snapshotPath, '/image/jpeg.cgi');
  } finally { await cam.close(); }
});

test('unreachable address gives a plain-language error', async () => {
  await assert.rejects(detect({ host: '127.0.0.1', port: 9, user: 'admin', pass: '' }), { code: 'UNREACHABLE' });
});

test('motion: quiet on a noisy still picture, fires when someone walks in, ignores lights switching', async () => {
  const d = new MotionDetector({ sensitivity: 5 });
  for (const f of still) assert.equal(d.feed(await decodeGray(f)).motion, false);
  let fired = false;
  for (const f of moving.slice(0, 6)) fired ||= d.feed(await decodeGray(f)).motion;
  assert.ok(fired, 'expected motion');
  const d2 = new MotionDetector();
  for (let i = 0; i < 5; i++) d2.feed(Buffer.alloc(3072, 40));
  const r = d2.feed(Buffer.alloc(3072, 200)); // night vision / lights on
  assert.equal(r.motion, false); assert.equal(r.lighting, true);
  assert.ok(thresholdFor(10) < thresholdFor(1));
});

test('ntfy alert sends the snapshot with a title and click-through link', async () => {
  const calls = [];
  const fake = async (url, opts) => { calls.push({ url, opts }); return { ok: true, status: 200 }; };
  await sendNtfy({ server: 'https://ntfy.example/', topic: 'cams-abc' }, { title: 'Motion: Garage', message: 'hi', image: still[0], click: 'http://192.168.1.2:8080/', tags: ['rotating_light'] }, fake);
  assert.equal(calls[0].url, 'https://ntfy.example/cams-abc');
  assert.equal(calls[0].opts.method, 'PUT');
  assert.equal(calls[0].opts.headers.Title, 'Motion: Garage');
  assert.equal(calls[0].opts.headers.Click, 'http://192.168.1.2:8080/');
  assert.equal(calls[0].opts.body, still[0]);
  assert.equal(await sendNtfy({ topic: '' }, {}, fake).then((r) => r.skipped), true);
  assert.match(headerSafe('Café door'), /^=\?UTF-8\?B\?/);
  await sendWebhook('https://hook.example/x', { title: 'T', message: 'M' }, fake);
  assert.equal(JSON.parse(calls[1].opts.body).content, 'T: M');
});

test('pan/tilt: picks the right D-Link move command and only for DCS-5000 models', async () => {
  assert.ok(hasPanTilt('DCS-5010L') && hasPanTilt('dcs-5020l') && !hasPanTilt('DCS-932L') && !hasPanTilt(''));
  const q = (m) => Object.fromEntries(new URL('http://x' + panTiltPath(m)).searchParams);
  assert.deepEqual(q({ pan: 15 }), { PanSingleMoveDegree: '15', TiltSingleMoveDegree: '1', PanTiltSingleMove: '5' });
  assert.equal(q({ pan: -20, tilt: 10 }).PanTiltSingleMove, '0'); // up-left
  assert.equal(q({ tilt: -10 }).PanTiltSingleMove, '7'); // down
  assert.equal(q({ pan: 9, tilt: -4 }).PanTiltSingleMove, '8'); // down-right
  assert.equal(q({ home: true }).PanTiltSingleMove, '4');
  assert.equal(q({ pan: 999 }).PanSingleMoveDegree, '180');
  assert.equal(panTiltPath({ pan: 0, tilt: 0 }), null);
  const cam = await startFakeCamera({ auth: 'digest', model: 'DCS-5010L', frames: still });
  try {
    await panTilt(new CamClient({ host: '127.0.0.1', port: cam.port, user: 'admin', pass: 'secret' }), { pan: -15 });
    assert.ok(cam.requests.some((u) => u.startsWith('/pantiltcontrol.cgi') && u.endsWith('PanTiltSingleMove=3')));
    await assert.rejects(panTilt(new CamClient({ host: '127.0.0.1', port: cam.port, user: 'admin', pass: 'wrong' }), { pan: 5 }), { code: 'AUTH' });
  } finally { await cam.close(); }
});

test('network scan finds a D-Link camera and skips other web devices', async () => {
  const cam = await startFakeCamera({ auth: 'basic', model: 'DCS-942L', frames: still, motionFrames: moving });
  const other = (await import('node:http')).createServer((q, s) => s.end('<title>Router</title>'));
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  try {
    const found = await discover({ hosts: ['127.0.0.1'], ports: [cam.port, other.address().port], useSsdp: false });
    assert.equal(found.length, 1);
    assert.equal(found[0].model, 'DCS-942L');
    assert.equal(found[0].dlink, true);
  } finally { await cam.close(); other.close(); }
});

test('video clips: the oldest are deleted first when clips go over the disk limit', async () => {
  const { EventStore } = await import('../lib/events.mjs');
  const fsp = await import('node:fs/promises'); const os = await import('node:os'); const path = await import('node:path');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'clips-'));
  const store = new EventStore(dir); await store.init();
  const evs = [];
  for (let i = 0; i < 3; i++) {
    const ev = await store.add({ type: 'motion', cameraId: 'c', cameraName: 'Yard', message: 'Motion' });
    await fsp.writeFile(store.clipPath(ev.id), Buffer.alloc(1000));
    store.update(ev.id, { clip: true, clipBytes: 1000, clipSeconds: 10 });
    evs.push(ev);
  }
  const changed = await store.capClips(2500);
  assert.deepEqual(changed.map((e) => e.id), [evs[0].id], 'only the oldest clip goes');
  assert.equal(store.get(evs[0].id).clip, undefined); assert.ok(store.get(evs[0].id), 'its event stays');
  await assert.rejects(fsp.access(store.clipPath(evs[0].id)));
  await store.clear();
  await assert.rejects(fsp.access(store.clipPath(evs[2].id)), 'clearing activity deletes clips too');
});

test('video clips play at real speed even when the camera frame rate changes mid-clip', async () => {
  const { Recorder } = await import('../lib/recorder.mjs');
  const { EventEmitter } = await import('node:events');
  const { execFileSync } = await import('node:child_process');
  const fsp = await import('node:fs/promises'); const os = await import('node:os'); const path = await import('node:path');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rec-'));
  const cam = new EventEmitter();
  const rec = new Recorder(cam, { preMs: 2000, postMs: 3000, log: { warn() {} } });
  // Quiet room: 3 frames/s for 2 s (this is what the old code guessed the rate from)...
  let t = 0;
  for (; t < 2000; t += 333) rec.frame(still[0], t);
  const done = rec.motion(path.join(dir, 'clip.mp4'), t);
  // ...then someone walks in and the camera speeds up to 12 frames/s for 4 s.
  for (const end = t + 4000; t < end; t += 83) rec.frame(moving[(t / 83 | 0) % moving.length], t);
  rec.finish();
  const clip = await done;
  const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', clip.file]).toString());
  // Real time covered: ~2 s of pre-roll + 4 s of motion = ~6 s. The old code made a 15 s slow-motion clip.
  assert.ok(seconds > 5 && seconds < 7, `clip lasts ${seconds}s, expected about 6s`);
  assert.ok(Math.abs(clip.seconds - seconds) <= 1, `reported length ${clip.seconds}s matches`);
  await fsp.rm(dir, { recursive: true, force: true });
});
