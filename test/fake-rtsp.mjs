// A pretend RTSP camera (like a Reolink or Amcrest): Digest login, H.264 over RTP, interleaved on the RTSP TCP connection.
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { sceneArgs } from './fake-camera.mjs';

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

/** Encode a scene to H.264 and split it into access units (arrays of NAL units, without start codes). */
export function h264Scene(opts = {}) {
  const fps = opts.fps || 10;
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...sceneArgs({ ...opts, fps }),
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', String(fps),
      '-x264-params', 'aud=1:repeat-headers=1', '-f', 'h264', 'pipe:1']);
    const out = [];
    p.stdout.on('data', (c) => out.push(c));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error('ffmpeg failed'));
      const b = Buffer.concat(out);
      const nals = []; let start = -1;
      for (let i = 0; i + 2 < b.length; i++) {
        if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) {
          if (start >= 0) nals.push(b.subarray(start, b[i - 1] === 0 ? i - 1 : i));
          start = i + 3; i += 2;
        }
      }
      if (start >= 0) nals.push(b.subarray(start));
      const aus = [];
      for (const n of nals) { if ((n[0] & 0x1f) === 9 || !aus.length) aus.push([]); if ((n[0] & 0x1f) !== 9) aus[aus.length - 1].push(n); }
      resolve(aus.filter((a) => a.length));
    });
  });
}

export async function startFakeRtsp({ user = 'admin', pass = 'secret', path = '/h264Preview_01_sub', fps = 10, still, moving, port = 0, host = '127.0.0.1' } = {}) {
  still ||= await h264Scene({ fps, seconds: 2 });
  moving ||= await h264Scene({ fps, seconds: 2, person: true });
  const realm = 'IP Camera'; const nonce = crypto.randomBytes(8).toString('hex');
  const cam = { mode: 'still', requests: [], sockets: new Set() };

  const authorized = (method, h) => {
    const a = h.authorization || '';
    const p = {}; for (const m of a.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) p[m[1]] = m[2] ?? m[3];
    if (!a.startsWith('Digest ') || p.username !== user || p.nonce !== nonce) return false;
    const ha1 = md5(`${user}:${realm}:${pass}`), ha2 = md5(`${method}:${p.uri}`);
    const want = p.qop ? md5(`${ha1}:${nonce}:${p.nc}:${p.cnonce}:${p.qop}:${ha2}`) : md5(`${ha1}:${nonce}:${ha2}`);
    return p.response === want;
  };

  const server = net.createServer((sock) => {
    cam.sockets.add(sock);
    let buf = ''; let timer = null; let seq = 0; let ts = 0; let i = 0;
    const ssrc = crypto.randomBytes(4).readUInt32BE();
    const rtp = (payload, marker) => {
      const h = Buffer.alloc(12);
      h[0] = 0x80; h[1] = (marker ? 0x80 : 0) | 96; h.writeUInt16BE(seq++ & 0xffff, 2); h.writeUInt32BE(ts >>> 0, 4); h.writeUInt32BE(ssrc, 8);
      const pkt = Buffer.concat([h, payload]);
      const frame = Buffer.alloc(4); frame[0] = 0x24; frame[1] = 0; frame.writeUInt16BE(pkt.length, 2);
      sock.write(Buffer.concat([frame, pkt]));
    };
    const sendAu = () => {
      const list = cam.mode === 'motion' ? moving : still;
      const au = list[i++ % list.length];
      au.forEach((nal, k) => {
        const last = k === au.length - 1;
        if (nal.length <= 1400) return rtp(nal, last);
        const hdr = nal[0];
        for (let off = 1; off < nal.length; off += 1400) {
          const end = Math.min(nal.length, off + 1400);
          const fu = Buffer.from([(hdr & 0xe0) | 28, (off === 1 ? 0x80 : 0) | (end === nal.length ? 0x40 : 0) | (hdr & 0x1f)]);
          rtp(Buffer.concat([fu, nal.subarray(off, end)]), last && end === nal.length);
        }
      });
      ts += 90000 / fps;
    };
    sock.on('data', (c) => {
      buf += c.toString('latin1');
      for (;;) {
        if (buf[0] === '$') { if (buf.length < 4) return; const len = (buf.charCodeAt(2) << 8) | buf.charCodeAt(3); if (buf.length < 4 + len) return; buf = buf.slice(4 + len); continue; }
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const lines = buf.slice(0, end).split('\r\n'); buf = buf.slice(end + 4);
        const [method, url] = lines[0].split(' ');
        const h = {}; for (const l of lines.slice(1)) { const k = l.indexOf(':'); if (k > 0) h[l.slice(0, k).trim().toLowerCase()] = l.slice(k + 1).trim(); }
        cam.requests.push(`${method} ${url}`);
        const reply = (status, extra = {}, body = '') => {
          const head = { CSeq: h.cseq || '1', ...extra }; if (body) head['Content-Length'] = Buffer.byteLength(body);
          sock.write(`RTSP/1.0 ${status}\r\n${Object.entries(head).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n${body}`);
        };
        if (method === 'OPTIONS') { reply('200 OK', { Public: 'OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN, GET_PARAMETER' }); continue; }
        let u; try { u = new URL(url); } catch { reply('400 Bad Request'); continue; }
        if (!(u.pathname + u.search).startsWith(path)) { reply('404 Not Found'); continue; }
        if (!authorized(method, h)) { reply('401 Unauthorized', { 'WWW-Authenticate': `Digest realm="${realm}", nonce="${nonce}"` }); continue; }
        const base = `rtsp://${u.host}${path}/`;
        if (method === 'DESCRIBE') {
          const sdp = `v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=Fake\r\nt=0 0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\na=fmtp:96 packetization-mode=1\r\na=control:trackID=0\r\n`;
          reply('200 OK', { 'Content-Base': base, 'Content-Type': 'application/sdp' }, sdp);
        } else if (method === 'SETUP') reply('200 OK', { Transport: 'RTP/AVP/TCP;unicast;interleaved=0-1', Session: '12345678;timeout=60' });
        else if (method === 'PLAY') { reply('200 OK', { Session: '12345678', 'RTP-Info': `url=${base}trackID=0;seq=0;rtptime=0` }); clearInterval(timer); i = 0; timer = setInterval(sendAu, 1000 / fps); }
        else if (method === 'TEARDOWN') { reply('200 OK', { Session: '12345678' }); clearInterval(timer); sock.end(); }
        else reply('200 OK', { Session: '12345678' });
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => { clearInterval(timer); cam.sockets.delete(sock); });
  });
  await new Promise((r) => server.listen(port, host, r));
  cam.port = server.address().port;
  cam.motion = (on = true) => { cam.mode = on ? 'motion' : 'still'; };
  cam.close = () => new Promise((r) => { for (const s of cam.sockets) s.destroy(); server.close(r); });
  return cam;
}
