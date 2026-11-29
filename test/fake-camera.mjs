// A pretend D-Link DCS camera (Basic or Digest login, MJPEG stream, snapshots, info.cgi) for tests and the demo.
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { MjpegParser } from '../lib/mjpeg.mjs';

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

function ffmpegFrames(args) {
  return new Promise((resolve, reject) => {
    const frames = [];
    const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args, '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '5', 'pipe:1']);
    const parser = new MjpegParser((f) => frames.push(f));
    p.stdout.on('data', (c) => parser.push(c));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(frames) : reject(new Error('ffmpeg failed'))));
  });
}

// A dim "room": wall, floor, a window. `person` adds someone walking across.
export function sceneArgs({ hue = '0x34404c', seconds = 2, fps = 5, person = false } = {}) {
  const parts = [
    `color=c=${hue}:s=640x360:r=${fps}:d=${seconds}[bg]`,
    `color=c=0x22282e:s=640x120:r=${fps}:d=${seconds}[floor]`,
    `color=c=0x8aa4b8:s=150x110:r=${fps}:d=${seconds}[win]`,
    `color=c=0x5a4636:s=120x150:r=${fps}:d=${seconds}[desk]`,
    `[bg][floor]overlay=0:240[a]`, `[a][win]overlay=420:50[b]`, `[b][desk]overlay=80:190[c]`,
  ];
  if (person) parts.push(`color=c=0xd0a070:s=70x140:r=${fps}:d=${seconds}[p]`, `[c][p]overlay=x='40+t*200':y=150,noise=alls=6:allf=t[out]`);
  else parts.push(`[c]noise=alls=6:allf=t[out]`);
  return ['-filter_complex', parts.join(';'), '-map', '[out]'];
}

export async function makeScene(opts = {}) { return ffmpegFrames(sceneArgs(opts)); }

export async function startFakeCamera({ model = 'DCS-930L', auth = 'basic', user = 'admin', pass = 'secret', fps = 5, mjpeg = true, frames, motionFrames, port = 0, host = '127.0.0.1' } = {}) {
  frames ||= await makeScene({ fps });
  motionFrames ||= await makeScene({ fps, person: true });
  const realm = model;
  const nonce = crypto.randomBytes(8).toString('hex');
  const cam = { mode: 'still', requests: [], streams: new Set(), i: 0 };

  function allowed(req) {
    if (auth === 'none') return true;
    const h = req.headers.authorization || '';
    if (auth === 'basic') return h === 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
    const p = {}; for (const m of h.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) p[m[1]] = m[2] ?? m[3];
    if (!h.startsWith('Digest ') || p.username !== user || p.nonce !== nonce) return false;
    const ha1 = md5(`${user}:${realm}:${pass}`); const ha2 = md5(`${req.method}:${p.uri}`);
    return p.response === md5(`${ha1}:${nonce}:${p.nc}:${p.cnonce}:${p.qop}:${ha2}`);
  }
  const frame = () => { const list = cam.mode === 'motion' ? motionFrames : frames; return list[cam.i++ % list.length]; };

  const server = http.createServer((req, res) => {
    cam.requests.push(req.url);
    if (req.url === '/' && auth === 'none') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(`<html><title>${model}</title>D-Link</html>`); }
    if (!allowed(req)) {
      res.writeHead(401, { 'WWW-Authenticate': auth === 'digest' ? `Digest realm="${realm}", nonce="${nonce}", qop="auth"` : `Basic realm="${realm}"` });
      return res.end('Unauthorized');
    }
    if (req.url === '/common/info.cgi') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(`model=${model}\nversion=1.09\nbuild=8\nname=${model}\nbrand=D-Link\n`); }
    if (req.url.startsWith('/pantiltcontrol.cgi')) { res.writeHead(204); return res.end(); }
    if (req.url === '/image/jpeg.cgi') { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(frame()); }
    if (req.url === '/video/mjpg.cgi' && mjpeg) {
      res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace;boundary=--video boundary--' });
      const send = () => { const f = frame(); res.write(`--video boundary--\r\nContent-length: ${f.length}\r\nContent-Type: image/jpeg\r\n\r\n`); res.write(f); res.write('\r\n'); };
      send();
      const t = setInterval(send, 1000 / fps);
      cam.streams.add(res);
      res.on('close', () => { clearInterval(t); cam.streams.delete(res); });
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(port, host, r));
  cam.port = server.address().port;
  cam.server = server;
  cam.motion = (on = true) => { cam.mode = on ? 'motion' : 'still'; cam.i = 0; };
  cam.close = () => new Promise((r) => { for (const s of cam.streams) s.destroy(); server.close(r); server.closeAllConnections(); });
  return cam;
}
