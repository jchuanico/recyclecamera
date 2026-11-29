// Settings, cameras and the dashboard password, stored in data/config.json (readable only by you).
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULTS = {
  armed: true,
  publicUrl: '',
  retentionDays: 14,
  clipsMaxGB: 10,
  alerts: { motion: true, offline: true, cooldownSec: 60, ntfy: { server: 'https://ntfy.sh', topic: '', token: '' }, webhook: '' },
  cameras: [],
  auth: null,
};

export const CAMERA_DEFAULTS = { port: 80, user: 'admin', pass: '', enabled: true, motion: true, alerts: true, record: true, sensitivity: 5, streamPath: '', snapshotPath: '', rtspPath: '', rtspPort: 554, model: '' };

export class Config {
  constructor(dir) { this.dir = dir; this.file = path.join(dir, 'config.json'); this.data = structuredClone(DEFAULTS); }

  async load() {
    await fs.mkdir(this.dir, { recursive: true });
    try {
      const saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.data = { ...structuredClone(DEFAULTS), ...saved, alerts: { ...DEFAULTS.alerts, ...saved.alerts, ntfy: { ...DEFAULTS.alerts.ntfy, ...saved.alerts?.ntfy } } };
      this.data.cameras = (saved.cameras || []).map((c) => ({ ...CAMERA_DEFAULTS, ...c }));
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error(`Could not read ${this.file}: ${e.message}`);
    }
    return this;
  }

  async save() {
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  setPassword(pw) {
    const salt = crypto.randomBytes(16).toString('hex');
    this.data.auth = { salt, hash: crypto.scryptSync(pw, salt, 32).toString('hex'), secret: this.data.auth?.secret || crypto.randomBytes(32).toString('hex') };
  }

  checkPassword(pw) {
    const a = this.data.auth;
    if (!a || typeof pw !== 'string') return false;
    const got = crypto.scryptSync(pw, a.salt, 32);
    return crypto.timingSafeEqual(got, Buffer.from(a.hash, 'hex'));
  }
}

export function newPassword() {
  const words = crypto.randomBytes(9).toString('base64url').replace(/[-_]/g, 'x');
  return `${words.slice(0, 4)}-${words.slice(4, 8)}-${words.slice(8, 12)}`;
}
