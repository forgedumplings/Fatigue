// Fetches a calendar link for the page, because browsers are not allowed to read
// calendar links directly. It stores and logs nothing, and only fetches from the
// calendar providers listed below.

const ALLOWED_HOSTS = [
  /^calendar\.google\.com$/,
  /^[a-z0-9-]+\.icloud\.com$/,
  /^outlook\.live\.com$/, /^outlook\.office\.com$/, /^outlook\.office365\.com$/,
];
const MAX_BYTES = 10 * 1024 * 1024;

function check(raw) {
  let url;
  try { url = new URL(String(raw).trim().replace(/^webcal:/i, 'https:')); } catch { throw new Error('That does not look like a link.'); }
  if (url.protocol !== 'https:') throw new Error('The link must start with https://');
  if (!ALLOWED_HOSTS.some(h => h.test(url.hostname))) throw new Error('Only Google, Apple and Outlook calendar links can be read here. Use a calendar file instead.');
  return url;
}

async function fetchCalendar(raw) {
  let url = check(raw);
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(url, { redirect: 'manual', headers: { Accept: 'text/calendar' } });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { url = check(new URL(res.headers.get('location'), url)); continue; }
    if (res.status === 404 || res.status === 403) throw new Error('The calendar refused that link. Copy the link again.');
    if (!res.ok) throw new Error(`The calendar returned an error (${res.status}).`);
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_BYTES) throw new Error('That calendar is too large.');
    const text = new TextDecoder().decode(buf);
    if (!text.includes('BEGIN:VCALENDAR')) throw new Error('That link is not a calendar.');
    return text;
  }
  throw new Error('Too many redirects.');
}

export async function onRequestPost({ request }) {
  try {
    const { url } = await request.json();
    const text = await fetchCalendar(url);
    return new Response(text, { headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-store' } });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || 'Something went wrong.' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }
}
