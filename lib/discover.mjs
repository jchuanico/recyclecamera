// Find D-Link cameras on the local network: UPnP/SSDP announcements plus a quick HTTP sweep of the subnet.
import http from 'node:http';
import dgram from 'node:dgram';
import os from 'node:os';
import { parseInfo } from './dlink.mjs';
import { portOpen, RTSP_PORT } from './rtsp.mjs';

const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);

export function localSubnets() {
  const out = new Set();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && isPrivate(a.address)) out.add(a.address.split('.').slice(0, 3).join('.'));
    }
  }
  return [...out].slice(0, 4);
}

export function looksLikeDlink({ server = '', realm = '', body = '' }) {
  return /\bd-?link\b|\bDCS-\d/i.test(`${server} ${realm} ${body}`);
}

function get(host, port, path, timeout) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path, timeout, headers: { Connection: 'close' } }, (res) => {
      let body = '';
      res.setEncoding('latin1');
      res.on('data', (c) => { if (body.length < 8192) body += c; else res.destroy(); });
      const done = () => resolve({ status: res.statusCode, headers: res.headers, body });
      res.on('end', done); res.on('close', done);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

export async function probe(host, port = 80, timeout = 1200) {
  const r = await get(host, port, '/', timeout);
  if (!r) return null;
  const realm = /realm="([^"]*)"/i.exec(r.headers['www-authenticate'] || '')?.[1] || '';
  const server = r.headers.server || '';
  const title = /<title>([^<]*)<\/title>/i.exec(r.body)?.[1]?.trim() || '';
  let model = /\bDCS-[\w-]+/i.exec(`${realm} ${title} ${server} ${r.body}`)?.[0] || '';
  const info = await get(host, port, '/common/info.cgi', timeout);
  if (info?.status === 200) {
    const i = parseInfo(info.body);
    model ||= i.model || '';
  }
  const dlink = looksLikeDlink({ server, realm, body: `${title} ${r.body} ${model}` });
  const camera = dlink || /camera|ipcam|webcam|netcam|reolink|amcrest|dahua|hikvision|tapo|foscam|axis|onvif/i.test(`${realm} ${title} ${server}`);
  return { host, port, model: model.toUpperCase(), name: title || realm || server, dlink, camera, needsLogin: r.status === 401 };
}

export function ssdp(timeout = 2500) {
  return new Promise((resolve) => {
    const found = new Map();
    let sock;
    try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }); } catch { return resolve([]); }
    const finish = () => { try { sock.close(); } catch {} resolve([...found.values()]); };
    sock.on('error', finish);
    sock.on('message', (msg, rinfo) => {
      const text = msg.toString();
      if (looksLikeDlink({ server: text })) found.set(rinfo.address, { host: rinfo.address, port: 80, source: 'upnp' });
    });
    sock.bind(() => {
      const q = 'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ssdp:all\r\n\r\n';
      sock.send(q, 1900, '239.255.255.250', () => {});
      setTimeout(finish, timeout);
    });
  });
}

async function pool(items, size, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const it = items[i++]; const r = await fn(it); if (r) out.push(r); }
  }));
  return out;
}

/** Returns camera-like devices, D-Link first. `hosts`/`ports` override the automatic subnet sweep (used in tests). */
export async function discover({ hosts, ports = [80, 8080], rtspPorts = [RTSP_PORT], useSsdp = true, timeout = 1200 } = {}) {
  const targets = new Map();
  const add = (host, port) => targets.set(`${host}:${port}`, { host, port });
  const ssdpHits = useSsdp ? ssdp() : Promise.resolve([]);
  if (hosts) for (const h of hosts) for (const p of ports) add(h, p);
  else {
    // Skip this computer's own addresses, so the dashboard doesn't find itself.
    const own = new Set(Object.values(os.networkInterfaces()).flat().map((a) => a?.address));
    for (const net of localSubnets()) for (let i = 1; i < 255; i++) if (!own.has(`${net}.${i}`)) for (const p of ports) add(`${net}.${i}`, p);
  }
  for (const h of await ssdpHits) add(h.host, h.port);
  const found = await pool([...targets.values()], 96, (t) => probe(t.host, t.port, timeout));
  // Newer cameras of most brands stream over RTSP (port 554); an open RTSP port is a strong sign of a camera.
  const allHosts = [...new Set([...targets.values()].map((t) => t.host))];
  const rtspHosts = new Set(await pool(allHosts, 96, async (h) => {
    for (const p of rtspPorts) if (await portOpen(h, p, Math.min(timeout, 800))) return h;
    return null;
  }));
  const byHost = new Map();
  for (const f of found) {
    if (rtspHosts.has(f.host)) Object.assign(f, { camera: true, rtsp: true });
    if (f.camera && (!byHost.has(f.host) || f.port === 80)) byHost.set(f.host, f);
  }
  for (const h of rtspHosts) if (!byHost.has(h)) byHost.set(h, { host: h, port: 80, model: '', name: '', dlink: false, camera: true, rtsp: true, needsLogin: true });
  return [...byHost.values()].sort((a, b) => b.dlink - a.dlink || a.host.localeCompare(b.host, undefined, { numeric: true }));
}
