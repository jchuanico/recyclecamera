// Try the dashboard without real cameras: three pretend D-Link cameras, one of which "sees" someone every 20 s.
// Run: npm run demo   then open http://localhost:8080 (password: demo-password)
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createApp } from '../server.mjs';
import { startFakeCamera, makeScene } from './fake-camera.mjs';
import { startFakeRtsp, h264Scene } from './fake-rtsp.mjs';

const dir = process.env.DATA_DIR || await fs.mkdtemp(path.join(os.tmpdir(), 'camdash-demo-'));
process.env.DASHBOARD_PASSWORD ||= 'demo-password';
const scenes = [['0x34404c', 'DCS-930L', 'Front door'], ['0x4a4038', 'DCS-932L', 'Garage'], ['0x2f4a3e', 'DCS-5020L', 'Back yard']];
const cams = [];
for (const [hue, model] of scenes) {
  cams.push(await startFakeCamera({ model, auth: 'digest', frames: await makeScene({ hue, seconds: 4 }), motionFrames: await makeScene({ hue, seconds: 3, person: true }) }));
}
// A newer RTSP camera (like a Reolink), added by pasting its rtsp:// address.
const porch = await startFakeRtsp({ still: await h264Scene({ hue: '0x3c3a52', seconds: 4 }), moving: await h264Scene({ hue: '0x3c3a52', seconds: 3, person: true }) });
const app = await createApp({ dataDir: dir, fetchImpl: async () => ({ ok: true, status: 200 }) });
const port = Number(process.env.PORT) || 8080;
await new Promise((r) => app.server.listen(port, '127.0.0.1', r));
if (!app.config.data.cameras.length) {
  const login = await fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: process.env.DASHBOARD_PASSWORD }) });
  const Cookie = login.headers.get('set-cookie').split(';')[0];
  for (const [i, c] of cams.entries()) {
    await fetch(`http://127.0.0.1:${port}/api/cameras`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie }, body: JSON.stringify({ name: scenes[i][2], host: '127.0.0.1', port: c.port, user: 'admin', pass: 'secret' }) });
  }
  await fetch(`http://127.0.0.1:${port}/api/cameras`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie }, body: JSON.stringify({ name: 'Porch (RTSP)', host: `rtsp://admin:secret@127.0.0.1:${porch.port}/h264Preview_01_sub` }) });
}
const garage = cams[1];
setInterval(() => { garage.motion(true); setTimeout(() => garage.motion(false), 3000); }, 20000);
setTimeout(() => { garage.motion(true); setTimeout(() => garage.motion(false), 3000); }, 4000);
console.log(`Demo running: http://localhost:${port}  (password: ${process.env.DASHBOARD_PASSWORD})  data: ${dir}`);
