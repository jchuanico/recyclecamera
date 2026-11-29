// RTSP cameras (Reolink, Amcrest/Dahua, Hikvision, Tapo, newer D-Link, most ONVIF cameras).
// ffmpeg pulls the RTSP stream and turns it into JPEG frames, so live view, motion and clips work as for MJPEG cameras.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { CamClient, AuthError, parseChallenges } from './http-auth.mjs';
import { MjpegParser } from './mjpeg.mjs';

export const RTSP_PORT = 554;

// Common stream addresses. Smaller "sub" streams come first: they are plenty for a dashboard and far lighter to process.
export const RTSP_PATHS = [
  ['/h264Preview_01_sub', 'Reolink'],
  ['/cam/realmonitor?channel=1&subtype=1', 'Amcrest / Dahua'],
  ['/Streaming/Channels/102', 'Hikvision'],
  ['/stream2', 'Tapo'],
  ['/live/profile.1', 'D-Link'],
  ['/live1.sdp', 'D-Link'],
  ['/play1.sdp', 'D-Link'],
  ['/h264Preview_01_main', 'Reolink'],
  ['/cam/realmonitor?channel=1&subtype=0', 'Amcrest / Dahua'],
  ['/Streaming/Channels/101', 'Hikvision'],
  ['/stream1', 'Tapo'],
  ['/live/profile.0', 'D-Link'],
  ['/onvif1', ''],
  ['/live/ch00_1', ''],
  ['/11', ''],
  ['/live', ''],
];

/** Split "rtsp://user:pass@host:port/path?x" into parts. Returns null if it isn't an rtsp:// URL. */
export function parseRtspUrl(s) {
  if (!/^rtsp:\/\//i.test(String(s || '').trim())) return null;
  let u;
  try { u = new URL(String(s).trim()); } catch { return null; }
  return {
    host: u.hostname, rtspPort: Number(u.port) || RTSP_PORT, rtspPath: (u.pathname || '/') + u.search,
    user: u.username ? decodeURIComponent(u.username) : undefined, pass: u.password ? decodeURIComponent(u.password) : undefined,
  };
}

export function rtspUrl({ host, rtspPort = RTSP_PORT, rtspPath = '/', user = '', pass = '' }, { withLogin = true } = {}) {
  const login = withLogin && user ? `${encodeURIComponent(user)}:${encodeURIComponent(pass || '')}@` : '';
  return `rtsp://${login}${host}:${rtspPort}${rtspPath.startsWith('/') ? '' : '/'}${rtspPath}`;
}

/** Remove any password from text before showing or logging it. */
export const redact = (s) => String(s).replace(/(rtsps?:\/\/)[^@\s/]*@/gi, '$1');

export function portOpen(host, port, timeout = 1500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port, timeout });
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.on('connect', () => done(true)); s.on('timeout', () => done(false)); s.on('error', () => done(false));
  });
}

/** One RTSP request on its own connection. Resolves { status, headers (raw pairs) }. */
function request(host, port, method, url, headers, timeout) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port, timeout });
    let buf = '';
    s.on('connect', () => {
      s.write(`${method} ${url} RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: recyclecamera\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
    });
    s.on('data', (c) => {
      buf += c.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) { if (buf.length > 65536) { s.destroy(); reject(new Error('Bad RTSP reply')); } return; }
      s.destroy();
      const lines = buf.slice(0, end).split('\r\n');
      const m = /^RTSP\/1\.\d\s+(\d+)/.exec(lines[0]);
      if (!m) return reject(new Error('Not an RTSP server'));
      const raw = [];
      for (const l of lines.slice(1)) { const i = l.indexOf(':'); if (i > 0) raw.push(l.slice(0, i).trim(), l.slice(i + 1).trim()); }
      resolve({ status: Number(m[1]), raw });
    });
    s.on('timeout', () => { s.destroy(); reject(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })); });
    s.on('error', reject);
    s.on('close', () => reject(new Error('Connection closed')));
  });
}

/** Ask whether a stream exists at this path (RTSP DESCRIBE, with Basic/Digest login). Resolves true/false; throws AuthError. */
export async function describe({ host, rtspPort = RTSP_PORT, rtspPath, user = '', pass = '' }, timeout = 3000) {
  const url = rtspUrl({ host, rtspPort, rtspPath }, { withLogin: false });
  const client = new CamClient({ host, user, pass });
  let r = await request(host, rtspPort, 'DESCRIBE', url, { Accept: 'application/sdp' }, timeout);
  if (r.status === 401) {
    const ch = parseChallenges(r.raw);
    client.auth = ch.find((c) => c.scheme === 'digest') || ch.find((c) => c.scheme === 'basic') || null;
    if (!client.auth) throw new AuthError('Camera refused access (unsupported login type)');
    r = await request(host, rtspPort, 'DESCRIBE', url, { Accept: 'application/sdp', Authorization: client.authHeader('DESCRIBE', url) }, timeout);
    if (r.status === 401) throw new AuthError();
  }
  return r.status === 200;
}

/** Start ffmpeg reading an RTSP stream; calls onFrame(jpeg) for each frame. Returns { proc, done } where done resolves with stderr text on exit. */
export function readRtsp(cfg, onFrame, { bin = 'ffmpeg', fps = 10, maxWidth = 1280 } = {}) {
  const proc = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-analyzeduration', '2000000', '-probesize', '2000000', '-i', rtspUrl(cfg), '-an',
    '-vf', `fps=${fps},scale='min(${maxWidth},iw)':-2`, '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '5', 'pipe:1'],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  const parser = new MjpegParser(onFrame);
  let err = '';
  proc.stdout.on('data', (c) => parser.push(c));
  proc.stderr.on('data', (c) => { if (err.length < 4000) err += c; });
  const done = new Promise((resolve) => {
    proc.on('error', (e) => resolve(e.code === 'ENOENT' ? 'ffmpeg is not installed (needed for RTSP cameras)' : e.message));
    proc.on('close', () => resolve(redact(err.trim())));
  });
  return { proc, done };
}

/** Find a working RTSP stream. Returns { rtspPath, rtspPort, brand } or null. Throws AuthError if the login is wrong. */
export async function detectRtsp(cfg, { paths = RTSP_PATHS, timeout = 3000 } = {}) {
  const rtspPort = Number(cfg.rtspPort) || RTSP_PORT;
  if (!(await portOpen(cfg.host, rtspPort, timeout))) return null;
  const list = cfg.rtspPath ? [[cfg.rtspPath, '']] : paths;
  for (const [rtspPath, brand] of list) {
    try {
      if (await describe({ ...cfg, rtspPort, rtspPath }, timeout)) return { rtspPath, rtspPort, brand };
    } catch (e) {
      if (e.code === 'AUTH') throw e;
    }
  }
  return null;
}

/** Grab one frame to prove the stream really plays (and to show a preview). Resolves a JPEG or null. */
export function firstRtspFrame(cfg, { bin = 'ffmpeg', timeout = 12000 } = {}) {
  return new Promise((resolve) => {
    let got = null;
    const { proc, done } = readRtsp(cfg, (f) => { if (!got) { got = f; proc.kill('SIGKILL'); } }, { bin });
    const t = setTimeout(() => proc.kill('SIGKILL'), timeout);
    done.then(() => { clearTimeout(t); resolve(got); });
  });
}
