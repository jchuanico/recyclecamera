// Event history (motion, offline, back online) with snapshot images, kept on disk.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export class EventStore {
  constructor(dir, { maxEvents = 5000 } = {}) {
    this.dir = dir; this.imgDir = path.join(dir, 'snapshots'); this.clipDir = path.join(dir, 'clips'); this.file = path.join(dir, 'events.json');
    this.maxEvents = maxEvents; this.events = []; this.saveTimer = null;
  }

  async init() {
    await fs.mkdir(this.imgDir, { recursive: true });
    await fs.mkdir(this.clipDir, { recursive: true });
    try { this.events = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch { this.events = []; }
  }

  async add({ type, cameraId, cameraName, message, score, image }) {
    const ev = { id: `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`, type, cameraId, cameraName, message, time: new Date().toISOString() };
    if (score != null) ev.score = Math.round(score * 1000) / 1000;
    if (image) { await fs.writeFile(this.imagePath(ev.id), image); ev.image = true; }
    this.events.unshift(ev);
    if (this.events.length > this.maxEvents) await this.drop(this.events.splice(this.maxEvents));
    this.scheduleSave();
    return ev;
  }

  list({ cameraId, type, limit = 100, before } = {}) {
    let list = this.events;
    if (cameraId) list = list.filter((e) => e.cameraId === cameraId);
    if (type) list = list.filter((e) => e.type === type);
    if (before) list = list.filter((e) => e.time < before);
    return list.slice(0, Math.min(Number(limit) || 100, 500));
  }

  get(id) { return this.events.find((e) => e.id === id); }
  clipPath(id) { return path.join(this.clipDir, `${String(id).replace(/[^\w-]/g, '')}.mp4`); }

  /** Change fields on an event (e.g. once its clip is saved). */
  update(id, fields) {
    const ev = this.get(id);
    if (!ev) return null;
    Object.assign(ev, fields);
    for (const [k, v] of Object.entries(fields)) if (v === undefined) delete ev[k];
    this.scheduleSave();
    return ev;
  }

  /** Delete the oldest clips (keeping their events and snapshots) until clips use at most maxBytes. Returns events changed. */
  async capClips(maxBytes) {
    if (!maxBytes) return [];
    const withClips = this.events.filter((e) => e.clip);
    let total = withClips.reduce((n, e) => n + (e.clipBytes || 0), 0);
    const changed = [];
    for (let i = withClips.length - 1; i >= 0 && total > maxBytes; i--) {
      const ev = withClips[i];
      await fs.rm(this.clipPath(ev.id), { force: true });
      total -= ev.clipBytes || 0;
      delete ev.clip; delete ev.clipBytes; delete ev.clipSeconds;
      changed.push(ev);
    }
    if (changed.length) this.scheduleSave();
    return changed;
  }

  imagePath(id) { return path.join(this.imgDir, `${String(id).replace(/[^\w-]/g, '')}.jpg`); }

  async prune(days) {
    if (!days) return 0;
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    const old = this.events.filter((e) => e.time < cutoff);
    if (!old.length) return 0;
    this.events = this.events.filter((e) => e.time >= cutoff);
    await this.drop(old); this.scheduleSave();
    return old.length;
  }

  async clear(cameraId) {
    const gone = cameraId ? this.events.filter((e) => e.cameraId === cameraId) : this.events;
    this.events = cameraId ? this.events.filter((e) => e.cameraId !== cameraId) : [];
    await this.drop(gone); await this.save();
  }

  async drop(list) {
    await Promise.all(list.flatMap((e) => [
      e.image && fs.rm(this.imagePath(e.id), { force: true }),
      (e.clip || e.recording) && fs.rm(this.clipPath(e.id), { force: true }),
    ].filter(Boolean)));
  }

  scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save().catch(() => {}), 300);
  }

  async save() {
    clearTimeout(this.saveTimer);
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.events));
    await fs.rename(tmp, this.file);
  }
}
