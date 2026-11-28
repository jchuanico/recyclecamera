// Minimal HTTP client for IP cameras: Basic and Digest auth, streaming responses.
import http from 'node:http';
import crypto from 'node:crypto';

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

export class AuthError extends Error {
  constructor(msg = 'Wrong username or password') { super(msg); this.code = 'AUTH'; }
}

export function parseChallenges(rawHeaders) {
  const out = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() !== 'www-authenticate') continue;
    const m = /^(\w+)\s*(.*)$/s.exec(rawHeaders[i + 1] || '');
    if (!m) continue;
    const params = { scheme: m[1].toLowerCase() };
    const re = /(\w+)\s*=\s*(?:"([^"]*)"|([^,\s]*))/g;
    let x;
    while ((x = re.exec(m[2]))) params[x[1].toLowerCase()] = x[2] ?? x[3];
    out.push(params);
  }
  return out;
}

export class CamClient {
  constructor({ host, port = 80, user = 'admin', pass = '' }) {
    this.host = host; this.port = Number(port) || 80;
    this.user = user ?? ''; this.pass = pass ?? '';
    this.auth = null; this.nc = 0;
  }

  authHeader(method, path) {
    const c = this.auth;
    if (!c) return undefined;
    if (c.scheme === 'basic') return 'Basic ' + Buffer.from(`${this.user}:${this.pass}`).toString('base64');
    const nc = (++this.nc).toString(16).padStart(8, '0');
    const cnonce = crypto.randomBytes(8).toString('hex');
    const qop = (c.qop || '').split(',').map((s) => s.trim()).includes('auth') ? 'auth' : null;
    let ha1 = md5(`${this.user}:${c.realm}:${this.pass}`);
    if (/md5-sess/i.test(c.algorithm || '')) ha1 = md5(`${ha1}:${c.nonce}:${cnonce}`);
    const ha2 = md5(`${method}:${path}`);
    const response = qop ? md5(`${ha1}:${c.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${c.nonce}:${ha2}`);
    let h = `Digest username="${this.user}", realm="${c.realm}", nonce="${c.nonce}", uri="${path}", response="${response}"`;
    if (c.opaque) h += `, opaque="${c.opaque}"`;
    if (c.algorithm) h += `, algorithm=${c.algorithm}`;
    if (qop) h += `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"`;
    return h;
  }

  once(path, timeout) {
    return new Promise((resolve, reject) => {
      const headers = { 'User-Agent': 'camera-dashboard', Connection: 'close' };
      const a = this.authHeader('GET', path);
      if (a) headers.Authorization = a;
      const req = http.get({ host: this.host, port: this.port, path, headers, timeout }, resolve);
      req.on('timeout', () => req.destroy(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })));
      req.on('error', reject);
    });
  }

  /** GET with auth negotiation. Resolves with the (unread) response. `timeout` is socket idle time. */
  async get(path, { timeout = 5000 } = {}) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await this.once(path, timeout);
      if (res.statusCode !== 401) return res;
      res.resume();
      const ch = parseChallenges(res.rawHeaders);
      const pick = ch.find((c) => c.scheme === 'digest') || ch.find((c) => c.scheme === 'basic');
      if (!pick) throw new AuthError('Camera refused access (unsupported login type)');
      const retriedSame = this.auth && this.auth.scheme === pick.scheme && !/true/i.test(pick.stale || '') && attempt > 0;
      if (retriedSame) throw new AuthError();
      this.auth = pick; this.nc = 0;
    }
    throw new AuthError();
  }
}

export function readBody(res, max = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    res.on('data', (c) => { n += c.length; if (n > max) { res.destroy(); reject(new Error('Response too large')); } else chunks.push(c); });
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
    res.on('aborted', () => reject(new Error('Connection dropped')));
  });
}
