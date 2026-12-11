// Serves the app and fetches iCal links on the browser's behalf (browsers are
// not allowed to fetch them directly). Nothing is stored or logged.
// Run with: node server.js

import http from 'node:http';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 5173;
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BYTES = 10 * 1024 * 1024;

const FILES = {
  '/': ['index.html', 'text/html'],
  '/index.html': ['index.html', 'text/html'],
  '/styles.css': ['styles.css', 'text/css'],
  '/app.js': ['app.js', 'text/javascript'],
  '/engine.js': ['engine.js', 'text/javascript'],
  '/ics.js': ['ics.js', 'text/javascript'],
  '/shift-list.js': ['shift-list.js', 'text/javascript'],
  '/vendor/ical.js': ['vendor/ical.js', 'text/javascript'],
  '/sw.js': ['sw.js', 'text/javascript'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icons/icon-192.png': ['icons/icon-192.png', 'image/png'],
  '/icons/icon-512.png': ['icons/icon-512.png', 'image/png'],
  '/icons/icon-maskable-512.png': ['icons/icon-maskable-512.png', 'image/png'],
  '/icons/apple-touch-icon.png': ['icons/apple-touch-icon.png', 'image/png'],
};

function isPrivate(ip) {
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivate(v.slice(7));
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

// Only public https addresses, so the server cannot be pointed at a private network.
async function checkUrl(raw) {
  let url;
  try { url = new URL(String(raw).trim().replace(/^webcal:/i, 'https:')); } catch { throw new Error('That does not look like a link.'); }
  if (url.protocol !== 'https:') throw new Error('The link must start with https://');
  const addrs = await dns.lookup(url.hostname, { all: true }).catch(() => []);
  if (!addrs.length) throw new Error('That address could not be found.');
  if (addrs.some(a => isPrivate(a.address))) throw new Error('That address is not allowed.');
  return url;
}

async function fetchCalendar(raw) {
  let url = await checkUrl(raw);
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { Accept: 'text/calendar' } });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = await checkUrl(new URL(res.headers.get('location'), url));
      continue;
    }
    if (res.status === 404 || res.status === 403) throw new Error('The calendar refused that link. Copy the secret iCal address again.');
    if (!res.ok) throw new Error(`The calendar returned an error (${res.status}).`);
    if (Number(res.headers.get('content-length')) > MAX_BYTES) throw new Error('That calendar is too large.');
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_BYTES) throw new Error('That calendar is too large.');
    const text = new TextDecoder().decode(buf);
    if (!text.includes('BEGIN:VCALENDAR')) throw new Error('That link is not a calendar. Use the address ending in .ics.');
    return text;
  }
  throw new Error('Too many redirects.');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 8192) { reject(new Error('Request too large.')); req.destroy(); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'POST' && pathname === '/api/ics') {
      const { url } = JSON.parse(await readBody(req) || '{}');
      const text = await fetchCalendar(url);
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(text);
      return;
    }
    const file = req.method === 'GET' && FILES[pathname];
    if (!file) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    const body = await readFile(path.join(ROOT, file[0]));
    const type = file[1].startsWith('image/') ? file[1] : `${file[1]}; charset=utf-8`;
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch (err) {
    const message = err.name === 'TimeoutError' ? 'The calendar took too long to answer.' : err.message || 'Something went wrong.';
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: message }));
  }
});

server.listen(PORT, HOST, () => console.log(`Overtime planner on http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}`));
