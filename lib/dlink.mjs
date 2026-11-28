// D-Link DCS camera knowledge: where older models serve video, and auto-detection.
import { CamClient, AuthError, readBody } from './http-auth.mjs';
import { MjpegParser } from './mjpeg.mjs';

// Live MJPEG streams, most common first (DCS-930L/932L/933L/942L/5020L/5222L/2130/2132L...).
export const STREAM_PATHS = ['/video/mjpg.cgi', '/video.cgi', '/mjpeg.cgi', '/video1.mjpg', '/video/mjpg.cgi?profileid=1', '/video2.mjpg'];
// Still images.
export const SNAPSHOT_PATHS = ['/image/jpeg.cgi', '/dms?nowprofileid=1', '/dms', '/image.jpg', '/snapshot.jpg', '/cgi-bin/snapshot.cgi'];

export function parseInfo(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*([\w.]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1].toLowerCase()] = m[2];
  }
  return out;
}

function netError(e, host) {
  if (e instanceof AuthError) return e;
  const code = e.code || '';
  if (['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    return Object.assign(new Error(`Can't reach a camera at ${host}. Check the address and that it's on the same network.`), { code: 'UNREACHABLE' });
  }
  return e;
}

/** Read the first frame from a stream path. Resolves a JPEG Buffer or null. */
export async function firstFrame(client, path, timeout = 5000) {
  const res = await client.get(path, { timeout });
  if (res.statusCode !== 200 || !/multipart/i.test(res.headers['content-type'] || '')) { res.resume(); return null; }
  return new Promise((resolve) => {
    const t = setTimeout(() => { res.destroy(); resolve(null); }, timeout);
    const p = new MjpegParser((f) => { clearTimeout(t); res.destroy(); resolve(f); });
    res.on('data', (c) => p.push(c));
    res.on('error', () => { clearTimeout(t); resolve(null); });
    res.on('end', () => { clearTimeout(t); resolve(null); });
  });
}

export async function snapshot(client, path, timeout = 5000) {
  const res = await client.get(path, { timeout });
  if (res.statusCode !== 200) { res.resume(); return null; }
  const body = await readBody(res);
  return body[0] === 0xff && body[1] === 0xd8 ? body : null;
}

/** Work out the model and which paths serve video. Throws AuthError / UNREACHABLE / no-video errors. */
export async function detect(cfg) {
  const client = new CamClient(cfg);
  let model = '';
  try {
    const res = await client.get('/common/info.cgi', { timeout: 4000 });
    if (res.statusCode === 200) {
      const info = parseInfo(await readBody(res, 64 * 1024));
      model = info.model || info.name || '';
    } else res.resume();
  } catch (e) {
    throw netError(e, cfg.host);
  }
  const result = { model, streamPath: '', snapshotPath: '', preview: null };
  const tryEach = async (paths, fn, key) => {
    for (const p of paths) {
      try {
        const img = await fn(client, p);
        if (img) { result[key] = p; result.preview ||= img; return; }
      } catch (e) {
        const err = netError(e, cfg.host);
        if (err.code === 'AUTH' || err.code === 'UNREACHABLE') throw err;
      }
    }
  };
  await tryEach(STREAM_PATHS, firstFrame, 'streamPath');
  await tryEach(SNAPSHOT_PATHS, snapshot, 'snapshotPath');
  if (!result.streamPath && !result.snapshotPath) {
    throw Object.assign(new Error('Connected, but this camera did not offer a video feed on any known D-Link address. Newer mydlink-only models (e.g. DCS-8000LH) have no local feed.'), { code: 'NOVIDEO' });
  }
  return result;
}

// Pan/tilt: the DCS-5000 series (5010L, 5020L, 5025L, 5222L...) swivel 340° and tilt about 100°.
export const hasPanTilt = (model) => /^DCS-5\d{3}/i.test(model || '');
const clampDeg = (n, max) => Math.min(max, Math.max(-max, Math.round(Number(n) || 0)));

/** The camera's single-move command. pan > 0 turns right, tilt > 0 looks up (degrees). `home` re-centres it. */
export function panTiltPath({ pan = 0, tilt = 0, home = false } = {}) {
  const p = clampDeg(pan, 180), t = clampDeg(tilt, 90);
  if (!home && !p && !t) return null;
  // 0 up-left, 1 up, 2 up-right, 3 left, 4 home, 5 right, 6 down-left, 7 down, 8 down-right
  const dir = home ? 4 : (t > 0 ? 0 : t < 0 ? 6 : 3) + (p < 0 ? 0 : p > 0 ? 2 : 1);
  return `/pantiltcontrol.cgi?PanSingleMoveDegree=${Math.max(1, Math.abs(p))}&TiltSingleMoveDegree=${Math.max(1, Math.abs(t))}&PanTiltSingleMove=${dir}`;
}

export async function panTilt(client, move) {
  const path = panTiltPath(move);
  if (!path) return;
  let res;
  try { res = await client.get(path, { timeout: 5000 }); } catch (e) { throw netError(e, client.host); }
  res.resume();
  if (res.statusCode >= 300) throw Object.assign(new Error('This camera did not accept the move command.'), { code: 'NOPTZ' });
}
