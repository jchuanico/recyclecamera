'use strict';
const $ = (s, el = document) => el.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k.nodeType ? k : document.createTextNode(String(k)));
  return el;
}

const S = { cameras: [], events: [], armed: true, settings: null, filter: '', tiles: new Map(), motionUntil: new Map() };
const STREAM_LIMIT = 3; // browsers allow ~6 connections per site (live updates + full-size view need some); more cameras use snapshots
const chimeOn = () => { try { return localStorage.getItem('chime') === '1'; } catch { return false; } };

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: opts.body ? { 'Content-Type': 'application/json' } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login' && data.code !== 'AUTH') { showLogin(); throw new Error(data.error || 'Please sign in'); }
  if (!res.ok) throw Object.assign(new Error(data.error || `Error ${res.status}`), { data, status: res.status });
  return data;
}

function ago(t) {
  if (!t) return '';
  const s = Math.round((Date.now() - new Date(t).getTime()) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
const clock = (t) => new Date(t).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit', second: '2-digit' });

function toast(text, bad = false) {
  const el = h('div', { class: `toast${bad ? ' bad' : ''}` }, text);
  $('#toasts').append(el);
  setTimeout(() => el.remove(), 6000);
}

function chime() {
  if (!chimeOn()) return;
  try {
    const ac = chime.ac ||= new AudioContext();
    const o = ac.createOscillator(), g = ac.createGain();
    o.frequency.value = 880; g.gain.setValueAtTime(0.15, ac.currentTime); g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + 0.5);
    o.connect(g).connect(ac.destination); o.start(); o.stop(ac.currentTime + 0.5);
  } catch {}
}

// ---------- login ----------
function showLogin() { $('#app').hidden = true; $('#login').hidden = false; live?.close(); }
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#login-error').textContent = '';
  try { await api('/api/login', { method: 'POST', body: { password: e.target.password.value } }); e.target.reset(); boot(); }
  catch (err) { $('#login-error').textContent = err.message; }
});

// ---------- cameras ----------
const STATUS_TEXT = { online: 'Live', offline: 'Offline', auth: 'Login failed', connecting: 'Connecting…' };
function useStream(cam) { return S.cameras.filter((c) => c.enabled).indexOf(cam) < STREAM_LIMIT; }

function renderGrid() {
  const grid = $('#grid');
  const shown = S.cameras.filter((c) => c.enabled);
  for (const [id, t] of S.tiles) if (!shown.find((c) => c.id === id)) { t.img.src = ''; t.el.remove(); S.tiles.delete(id); }
  if (!shown.length) {
    grid.replaceChildren(h('div', { class: 'card empty' },
      h('h2', {}, S.cameras.length ? 'All cameras are hidden' : 'Add your first camera'),
      h('p', { class: 'muted' }, 'Plug the camera in and let it join your Wi-Fi, then let the dashboard look for it. Old D-Link DCS models (930L, 932L, 942L, 5020L, 2130 and similar) work without the mydlink cloud.'),
      h('button', { class: 'btn primary', type: 'button', onclick: openAdd }, 'Find and add a camera')));
    S.tiles.clear();
  } else {
    grid.querySelector('.empty')?.remove();
    shown.forEach((cam, i) => {
      let t = S.tiles.get(cam.id);
      if (!t) { t = makeTile(cam); S.tiles.set(cam.id, t); }
      if (grid.children[i] !== t.el) grid.insertBefore(t.el, grid.children[i] || null); // only move when order changed
      updateTile(cam);
    });
  }
  const on = S.cameras.filter((c) => c.status === 'online').length;
  $('#summary').textContent = S.cameras.length ? `${on} of ${S.cameras.length} live` : '';
  const sel = $('#ev-filter'), cur = sel.value;
  sel.replaceChildren(h('option', { value: '' }, 'All cameras'), ...S.cameras.map((c) => h('option', { value: c.id }, c.name)));
  sel.value = S.cameras.some((c) => c.id === cur) ? cur : '';
}

function makeTile(cam) {
  const img = h('img', { alt: `Live view: ${cam.name}` });
  const over = h('div', { class: 'over', hidden: true });
  const name = h('span'), dot = h('span', { class: 'dot' });
  const meta = h('span', { class: 'meta' });
  const el = h('article', { class: 'card tile', 'data-id': cam.id },
    h('div', { class: 'feed', onclick: () => openViewer(cam.id) }, img, over,
      h('span', { class: 'chip' }, dot, name), h('span', { class: 'chip motion-chip' }, 'Motion'),
      cam.ptz && ptzPad(cam.id)),
    h('div', { class: 'tile-foot' }, meta,
      h('button', { class: 'btn expand', type: 'button', onclick: () => openViewer(cam.id), title: 'Full size' }, 'Expand'),
      h('button', { class: 'btn', type: 'button', onclick: () => openEdit(cam.id), 'aria-label': `Settings for ${cam.name}` }, 'Settings')));
  const t = { el, img, over, name, dot, meta, mode: '' };
  return t;
}

function setFeed(t, cam) {
  const mode = document.hidden ? 'paused' : useStream(cam) ? 'stream' : 'snap';
  if (mode === t.mode) return;
  t.mode = mode; clearInterval(t.timer);
  if (mode === 'stream') t.img.src = `/api/cameras/${cam.id}/stream`;
  else if (mode === 'snap') { const load = () => { t.img.src = `/api/cameras/${cam.id}/snapshot.jpg?t=${Date.now()}`; }; load(); t.timer = setInterval(load, 1500); }
  else t.img.removeAttribute('src');
}

function updateTile(cam) {
  const t = S.tiles.get(cam.id);
  if (!t) return;
  t.name.textContent = cam.name;
  t.dot.className = `dot ${cam.status}`;
  t.dot.title = STATUS_TEXT[cam.status] || cam.status;
  const bits = [cam.model || 'Camera', cam.host];
  bits.push(cam.motion ? (cam.lastMotionAt ? `motion ${ago(cam.lastMotionAt)}` : 'no motion yet') : 'motion off');
  t.meta.textContent = bits.join(' · ');
  if (cam.status === 'online' || (cam.status === 'connecting' && cam.lastFrameAt)) { t.over.hidden = true; }
  else {
    t.over.hidden = false;
    const msg = {
      offline: ['Camera offline', `${cam.error || 'No picture.'} Check that it has power and Wi-Fi. Retrying automatically.`],
      auth: ['Wrong username or password', 'Open Settings for this camera and re-enter its login.'],
      connecting: ['Connecting…', ''],
    }[cam.status] || [cam.status, ''];
    t.over.replaceChildren(h('div', {}, h('b', {}, msg[0]), msg[1]));
  }
  t.el.classList.toggle('motion', (S.motionUntil.get(cam.id) || 0) > Date.now());
  setFeed(t, cam);
}

document.addEventListener('visibilitychange', () => { for (const c of S.cameras) updateTile(c); });
setInterval(() => { for (const c of S.cameras) updateTile(c); renderEventTimes(); }, 5000);

// ---------- events ----------
function evThumb(ev) {
  if (!ev.image) return h('span', { class: 'thumb', 'aria-hidden': 'true' }, ev.type === 'offline' ? '⚠' : '✓');
  const img = h('img', { src: `/api/events/${ev.id}.jpg`, alt: '', loading: 'lazy' });
  const badge = ev.clip ? h('span', { class: 'clip-badge' }, `▶ ${clipLength(ev.clipSeconds)}`)
    : ev.recording ? h('span', { class: 'clip-badge rec' }, '● Recording') : null;
  return h('span', { class: 'thumb' }, img, badge);
}
function clipLength(s) { s = Math.max(1, s || 0); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }
const fmtBytes = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);
const EV_TITLE = { motion: 'Motion', offline: 'Went offline', online: 'Back online' };
function evItem(ev, fresh = false) {
  return h('li', { class: `ev ${ev.type}${fresh ? ' new' : ''}`, tabindex: '0', 'data-id': ev.id,
    onclick: () => openEvent(ev), onkeydown: (e) => { if (e.key === 'Enter') openEvent(ev); } },
    evThumb(ev), h('div', {}, h('div', { class: 't1' }, `${ev.clip ? 'Motion video' : EV_TITLE[ev.type] || ev.type} · ${ev.cameraName}`), h('div', { class: 't2', 'data-time': ev.time, title: clock(ev.time) }, ago(ev.time))));
}
function renderEvents() {
  const list = S.events.filter((e) => !S.filter || e.cameraId === S.filter);
  $('#ev-list').replaceChildren(...list.map((e) => evItem(e)));
  $('#ev-empty').hidden = list.length > 0;
}
function renderEventTimes() { for (const el of document.querySelectorAll('.ev .t2[data-time]')) el.textContent = ago(el.dataset.time); }
async function loadEvents() {
  const q = S.filter ? `&camera=${encodeURIComponent(S.filter)}` : '';
  S.events = (await api(`/api/events?limit=150${q}`)).events;
  renderEvents();
}
$('#ev-filter').addEventListener('change', (e) => { S.filter = e.target.value; loadEvents(); });

// ---------- pan / tilt ----------
const FOV = { h: 45, v: 34 }; // roughly how many degrees a DCS-5010L sees across and down the picture
const STEP = 15;
async function move(id, m) {
  try { await api(`/api/cameras/${id}/move`, { method: 'POST', body: m }); }
  catch (err) { toast(err.message, true); }
}
function ptzPad(id) {
  const b = (label, title, m, cls) => h('button', { class: `ptz-btn ${cls}`, type: 'button', title, 'aria-label': title,
    onclick: (e) => { e.stopPropagation(); move(id, m); } }, label);
  return h('div', { class: 'ptz-pad', onclick: (e) => e.stopPropagation() },
    b('▲', 'Look up', { tilt: STEP }, 'up'), b('◀', 'Turn left', { pan: -STEP }, 'left'),
    b('⌂', 'Back to the middle', { home: true }, 'home'),
    b('▶', 'Turn right', { pan: STEP }, 'right'), b('▼', 'Look down', { tilt: -STEP }, 'down'));
}

// In the full-size view: drag the picture to look around (like moving a map), tap a spot to centre on it.
let viewing = null, drag = null;
const vimg = $('#view-img');
function picRect() { // the area the picture actually fills (it's letterboxed with object-fit: contain)
  const r = vimg.getBoundingClientRect(), iw = vimg.naturalWidth || 4, ih = vimg.naturalHeight || 3;
  const s = Math.min(r.width / iw, r.height / ih), w = iw * s, hh = ih * s;
  return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - hh) / 2, width: w, height: hh };
}
function endDrag() { drag = null; vimg.style.transform = ''; vimg.classList.remove('dragging'); }
vimg.addEventListener('pointerdown', (e) => {
  if (!viewing?.ptz || e.button > 0) return;
  e.preventDefault(); drag = { x: e.clientX, y: e.clientY };
  vimg.setPointerCapture(e.pointerId); vimg.classList.add('dragging');
});
vimg.addEventListener('pointermove', (e) => { if (drag) vimg.style.transform = `translate(${e.clientX - drag.x}px, ${e.clientY - drag.y}px)`; });
vimg.addEventListener('pointercancel', endDrag);
vimg.addEventListener('pointerup', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y, r = picRect();
  endDrag();
  let pan, tilt;
  if (Math.hypot(dx, dy) < 6) { // a tap
    pan = ((e.clientX - r.left) / r.width - 0.5) * FOV.h;
    tilt = (0.5 - (e.clientY - r.top) / r.height) * FOV.v;
  } else { pan = (-dx / r.width) * FOV.h; tilt = (dy / r.height) * FOV.v; }
  pan = Math.abs(pan) < 2 ? 0 : Math.round(pan); tilt = Math.abs(tilt) < 2 ? 0 : Math.round(tilt);
  if (pan || tilt) move(viewing.id, { pan, tilt });
});
$('#view-dlg').addEventListener('keydown', (e) => {
  const m = { ArrowUp: { tilt: STEP }, ArrowDown: { tilt: -STEP }, ArrowLeft: { pan: -STEP }, ArrowRight: { pan: STEP }, Home: { home: true } }[e.key];
  if (viewing?.ptz && m) { e.preventDefault(); move(viewing.id, m); }
});
function setViewing(cam) {
  viewing = cam; endDrag();
  $('#view-stage').querySelector('.ptz-pad')?.remove();
  if (cam?.ptz) $('#view-stage').append(ptzPad(cam.id));
  $('#view-hint').hidden = !cam?.ptz;
  vimg.classList.toggle('can-move', !!cam?.ptz);
}

// ---------- viewer ----------
function openViewer(id) {
  const cam = S.cameras.find((c) => c.id === id);
  if (!cam) return;
  setViewing(cam); showVideo(null);
  $('#view-title').textContent = cam.name;
  $('#view-sub').textContent = `${STATUS_TEXT[cam.status] || ''} · ${cam.host}`;
  $('#view-img').src = `/api/cameras/${id}/stream`;
  $('#view-img').alt = `Live view: ${cam.name}`;
  $('#view-dl').href = `/api/cameras/${id}/snapshot.jpg`;
  $('#view-dl').download = `${cam.name}-${new Date().toISOString().slice(0, 19).replace(/:/g, '')}.jpg`;
  $('#view-dlg').showModal();
}
function showVideo(src) {
  const v = $('#view-video');
  vimg.hidden = !!src; v.hidden = !src;
  if (src) { v.src = src; v.play().catch(() => {}); } else { v.pause(); v.removeAttribute('src'); v.load(); }
}
function openEvent(ev) {
  setViewing(null);
  $('#view-title').textContent = `${ev.clip ? 'Motion video' : EV_TITLE[ev.type] || ev.type} · ${ev.cameraName}`;
  $('#view-sub').textContent = clock(ev.time) + (ev.recording ? ' · still recording, the video appears when it finishes' : '');
  showVideo(null);
  if (ev.clip) {
    showVideo(`/api/events/${ev.id}.mp4`); vimg.removeAttribute('src');
    $('#view-dl').hidden = false; $('#view-dl').href = `/api/events/${ev.id}.mp4`;
    $('#view-dl').download = `${ev.cameraName}-${ev.time.slice(0, 19).replace(/:/g, '')}.mp4`;
  } else if (ev.image) { $('#view-img').src = `/api/events/${ev.id}.jpg`; $('#view-dl').hidden = false; $('#view-dl').href = `/api/events/${ev.id}.jpg`; $('#view-dl').download = `${ev.cameraName}-${ev.time.slice(0, 19).replace(/:/g, '')}.jpg`; }
  else { $('#view-img').removeAttribute('src'); $('#view-dl').hidden = true; }
  $('#view-img').alt = ev.message || '';
  $('#view-dlg').showModal();
}
$('#view-close').addEventListener('click', () => $('#view-dlg').close());
$('#view-dlg').addEventListener('close', () => { showVideo(null); $('#view-img').removeAttribute('src'); $('#view-dl').hidden = false; if (location.hash) history.replaceState(null, '', location.pathname); });

// ---------- add camera ----------
function openAdd() {
  const f = $('#add-form'); f.reset(); $('#add-error').textContent = ''; $('#scan-list').replaceChildren(); $('#scan-status').textContent = '';
  $('#add-dlg').showModal();
}
$('#add-btn').addEventListener('click', openAdd);
$('#scan-btn').addEventListener('click', async (e) => {
  const btn = e.currentTarget; btn.disabled = true;
  $('#scan-status').textContent = 'Looking… this takes about 10 seconds.'; $('#scan-list').replaceChildren();
  try {
    const { devices, known } = await api('/api/discover', { method: 'POST', body: {} });
    const fresh = devices.filter((d) => !known.includes(d.host));
    $('#scan-status').textContent = fresh.length ? `Found ${fresh.length}:` : devices.length ? 'Every camera found is already added.' : 'No cameras found. Type its IP address below (your router’s device list shows it).';
    $('#scan-list').replaceChildren(...fresh.map((d) => h('li', {},
      h('span', {}, h('b', {}, d.model || (d.dlink ? 'D-Link camera' : d.rtsp ? 'Camera (RTSP)' : 'Possible camera')), ` · ${d.host}${d.port !== 80 ? `:${d.port}` : ''}`),
      h('button', { class: 'btn', type: 'button', onclick: () => { const f = $('#add-form'); f.host.value = d.port !== 80 ? `${d.host}:${d.port}` : d.host; if (!f.name.value) f.name.value = d.model || ''; f.pass.focus(); } }, 'Use'))));
  } catch (err) { $('#scan-status').textContent = err.message; }
  btn.disabled = false;
});
$('#add-form').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  const f = e.target, btn = $('#add-submit');
  btn.disabled = true; btn.textContent = 'Connecting…'; $('#add-error').textContent = '';
  try {
    const { camera } = await api('/api/cameras', { method: 'POST', body: { name: f.name.value, host: f.host.value, user: f.user.value, pass: f.pass.value } });
    $('#add-dlg').close(); toast(`${camera.name} added${camera.motion ? ' with motion alerts' : ''}.`);
    await refresh();
  } catch (err) {
    $('#add-error').textContent = err.message;
    if (err.data?.code === 'AUTH') f.pass.focus();
  }
  btn.disabled = false; btn.textContent = 'Connect';
});

// ---------- edit camera ----------
let editing = null;
function openEdit(id) {
  const cam = S.cameras.find((c) => c.id === id);
  if (!cam) return;
  editing = cam;
  const f = $('#edit-form');
  for (const k of ['name', 'host', 'port', 'user', 'rtspPath', 'rtspPort']) f[k].value = cam[k] ?? '';
  f.pass.value = '';
  for (const k of ['enabled', 'motion', 'alerts', 'record']) f[k].checked = !!cam[k];
  f.record.disabled = !S.motionAvailable;
  f.sensitivity.value = cam.sensitivity; $('#sens-val').textContent = `(${cam.sensitivity} of 10)`;
  $('#edit-meta').textContent = [cam.model, cam.rtspPath ? `RTSP stream ${cam.rtspPath}` : cam.streamPath ? `live stream ${cam.streamPath}` : `snapshots ${cam.snapshotPath}`, cam.fps ? `${cam.fps} fps` : ''].filter(Boolean).join(' · ');
  $('#edit-error').textContent = '';
  $('#edit-dlg').showModal();
}
$('#edit-form').sensitivity.addEventListener('input', (e) => { $('#sens-val').textContent = `(${e.target.value} of 10)`; });
$('#edit-form').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  const f = e.target;
  try {
    await api(`/api/cameras/${editing.id}`, { method: 'PATCH', body: { name: f.name.value, host: f.host.value, port: Number(f.port.value) || 80, rtspPath: f.rtspPath.value, rtspPort: Number(f.rtspPort.value) || 554, user: f.user.value, pass: f.pass.value, enabled: f.enabled.checked, motion: f.motion.checked, alerts: f.alerts.checked, record: f.record.checked, sensitivity: Number(f.sensitivity.value) } });
    $('#edit-dlg').close(); await refresh();
  } catch (err) { $('#edit-error').textContent = err.message; }
});
$('#del-btn').addEventListener('click', async () => {
  if (!confirm(`Remove ${editing.name} from the dashboard? Its past activity is deleted too.`)) return;
  await api(`/api/cameras/${editing.id}?events=1`, { method: 'DELETE' });
  $('#edit-dlg').close(); await refresh(); loadEvents();
});

// ---------- settings ----------
function openSettings() {
  const s = S.settings, f = $('#settings-form');
  f.topic.value = s.alerts.ntfy.topic; f.server.value = s.alerts.ntfy.server; f.token.value = ''; f.token.placeholder = s.alerts.ntfy.hasToken ? '(saved)' : '(none)';
  f.webhook.value = s.alerts.webhook; f.motion.checked = s.alerts.motion; f.offline.checked = s.alerts.offline;
  f.cooldownSec.value = s.alerts.cooldownSec; f.chime.checked = chimeOn();
  f.publicUrl.value = s.publicUrl || S.suggestedUrl || ''; f.retentionDays.value = s.retentionDays; f.clipsMaxGB.value = s.clipsMaxGB;
  $('#clips-usage').textContent = S.clips?.count ? `${S.clips.count} clips saved, using ${fmtBytes(S.clips.bytes)}. The oldest are deleted first when the limit is reached.` : 'No video clips saved yet.';
  f.currentPassword.value = ''; f.newPassword.value = '';
  $('#settings-error').textContent = ''; $('#test-status').textContent = '';
  $('#settings-dlg').showModal();
}
function settingsBody(f, withPassword = true) {
  const b = { publicUrl: f.publicUrl.value, retentionDays: Number(f.retentionDays.value), clipsMaxGB: Number(f.clipsMaxGB.value),
    alerts: { motion: f.motion.checked, offline: f.offline.checked, cooldownSec: Number(f.cooldownSec.value), webhook: f.webhook.value, ntfy: { topic: f.topic.value, server: f.server.value, token: f.token.value } } };
  if (withPassword && f.newPassword.value) { b.newPassword = f.newPassword.value; b.currentPassword = f.currentPassword.value; }
  return b;
}
$('#settings-btn').addEventListener('click', openSettings);
$('#gen-topic').addEventListener('click', () => {
  const r = crypto.getRandomValues(new Uint8Array(9));
  $('#settings-form').topic.value = 'cams-' + Array.from(r, (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
});
$('#test-alert').addEventListener('click', async () => {
  const f = $('#settings-form');
  $('#test-status').textContent = 'Sending…';
  try {
    const st = await api('/api/settings', { method: 'POST', body: settingsBody(f, false) });
    S.settings = st.settings;
    await api('/api/test-alert', { method: 'POST', body: {} });
    $('#test-status').textContent = 'Sent. Check your phone.';
  } catch (err) { $('#test-status').textContent = err.message; }
});
$('#settings-form').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  const f = e.target;
  try { localStorage.setItem('chime', f.chime.checked ? '1' : '0'); } catch {}
  if (f.chime.checked) chime.ac ||= new AudioContext();
  try { const st = await api('/api/settings', { method: 'POST', body: settingsBody(f) }); applyState(st); $('#settings-dlg').close(); toast('Settings saved.'); }
  catch (err) { $('#settings-error').textContent = err.message; }
});
$('#clear-ev').addEventListener('click', async () => {
  if (!confirm('Delete all activity and saved snapshots?')) return;
  await api('/api/events', { method: 'DELETE' }); S.events = []; renderEvents();
});
$('#logout').addEventListener('click', async () => { await api('/api/logout', { method: 'POST', body: {} }); $('#settings-dlg').close(); showLogin(); });

// ---------- arm ----------
function renderArm() {
  $('#arm').setAttribute('aria-pressed', String(S.armed));
  $('#arm-label').textContent = S.armed ? 'Alerts on' : 'Alerts paused';
  $('#arm').title = S.armed ? 'Motion alerts are being sent. Click to pause.' : 'Motion is still recorded, but no alerts are sent. Click to turn on.';
}
$('#arm').addEventListener('click', async () => {
  const st = await api('/api/settings', { method: 'POST', body: { armed: !S.armed } });
  applyState(st); toast(S.armed ? 'Motion alerts on.' : 'Motion alerts paused. Activity is still recorded.');
});

// ---------- state + live updates ----------
function applyState(st) {
  S.cameras = st.cameras; S.armed = st.armed; S.settings = st.settings; S.suggestedUrl = st.suggestedUrl;
  S.motionAvailable = st.motionAvailable; if (st.clips) S.clips = st.clips;
  renderArm(); renderGrid();
  const warn = [];
  if (!st.motionAvailable) warn.push('ffmpeg is not installed on the computer running the dashboard, so motion detection is off. Live view still works.');
  if (st.cameras.length && !st.settings.alerts.ntfy.topic && !st.settings.alerts.webhook) warn.push('Phone alerts aren’t set up yet: open Settings (⚙).');
  $('#banner').hidden = !warn.length;
  $('#banner').replaceChildren(...warn.map((w) => h('div', {}, w)));
}
async function refresh() { applyState(await api('/api/state')); }

let live;
function connectLive() {
  live?.close();
  live = new EventSource('/api/live');
  live.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === 'camera') {
      const i = S.cameras.findIndex((c) => c.id === msg.camera.id);
      if (i >= 0) { S.cameras[i] = msg.camera; renderGrid(); }
    } else if (msg.type === 'cameras' || msg.type === 'settings') refresh();
    else if (msg.type === 'motion') {
      S.motionUntil.set(msg.cameraId, Date.now() + 8000);
      const cam = S.cameras.find((c) => c.id === msg.cameraId);
      if (cam) { cam.lastMotionAt = Date.now(); updateTile(cam); setTimeout(() => updateTile(cam), 8100); }
    } else if (msg.type === 'event') {
      const ev = msg.event;
      S.events.unshift(ev);
      if (!S.filter || S.filter === ev.cameraId) { $('#ev-list').prepend(evItem(ev, true)); $('#ev-empty').hidden = true; }
      if (ev.type === 'motion') { chime(); toast(`Motion on ${ev.cameraName}`, true); }
      else toast(`${ev.cameraName}: ${ev.message}`, ev.type === 'offline');
    } else if (msg.type === 'event-updated' && msg.event) {
      const i = S.events.findIndex((e) => e.id === msg.event.id);
      if (i >= 0) S.events[i] = msg.event;
      const li = document.querySelector(`.ev[data-id="${msg.event.id}"]`);
      if (li) li.replaceWith(evItem(msg.event));
    } else if (msg.type === 'events-cleared') { S.events = []; renderEvents(); }
  };
  live.onerror = () => { /* EventSource reconnects by itself */ };
}

async function boot() {
  try { await refresh(); } catch { return; }
  $('#login').hidden = true; $('#app').hidden = false;
  connectLive(); await loadEvents();
  const m = /event=([\w-]+)/.exec(location.hash);
  if (m) { const ev = S.events.find((e) => e.id === m[1]); if (ev) openEvent(ev); }
}
boot();
