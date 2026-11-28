// Outgoing alerts: ntfy push notifications (free phone app) and a generic webhook.

// HTTP header values must be ASCII; ntfy accepts RFC 2047 encoded words for anything else.
export const headerSafe = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);

export async function sendNtfy(ntfy, { title, message, image, click, tags = [], priority = 3 }, fetchImpl = fetch) {
  if (!ntfy?.topic) return { skipped: true };
  const server = (ntfy.server || 'https://ntfy.sh').replace(/\/+$/, '');
  const headers = { Title: headerSafe(title), Tags: tags.join(','), Priority: String(priority) };
  if (click) headers.Click = click;
  if (ntfy.token) headers.Authorization = `Bearer ${ntfy.token}`;
  let body = message;
  if (image) { headers.Filename = 'snapshot.jpg'; headers.Message = headerSafe(message); body = image; }
  const res = await fetchImpl(`${server}/${encodeURIComponent(ntfy.topic)}`, { method: image ? 'PUT' : 'POST', headers, body, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`ntfy answered HTTP ${res.status}`);
  return { ok: true };
}

export async function sendWebhook(url, payload, fetchImpl = fetch) {
  if (!url) return { skipped: true };
  // `content` makes Discord webhooks show the text; other services can read the structured fields.
  const res = await fetchImpl(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: `${payload.title}: ${payload.message}`, ...payload }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Webhook answered HTTP ${res.status}`);
  return { ok: true };
}

export async function sendAll(alerts, payload, { fetchImpl = fetch, log = console } = {}) {
  const results = await Promise.allSettled([
    sendNtfy(alerts.ntfy, payload, fetchImpl),
    sendWebhook(alerts.webhook, { title: payload.title, message: payload.message, type: payload.type, camera: payload.camera, time: payload.time, snapshotUrl: payload.snapshotUrl }, fetchImpl),
  ]);
  const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason?.message || String(r.reason));
  for (const e of errors) log.warn?.(`Alert failed: ${e}`);
  return { errors, sent: results.filter((r) => r.status === 'fulfilled' && r.value.ok).length };
}
