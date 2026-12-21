// server/server.js: the clinic website's server.
//
//   Start it from the clinic-site folder:   npm start
//     (runs: node --env-file=.env server/server.js, so copy .env.example to .env first)
//   Turn on the admin list:                 set ADMIN_TOKEN in .env
//   Turn on Telegram alerts:                set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env
//
// It does two jobs:
//   1. Sends the website's files (index.html, robots.txt, ...) to the browser.
//   2. Runs a small booking API:
//        POST /api/appointments   a patient books a slot
//        GET  /api/appointments   the clinic lists bookings (needs the admin token)
//
// No libraries: everything here is built into Node.

'use strict';
const http = require('node:http');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const validateBooking = require('./validate.js');
const telegram = require('./telegram.js');

// ============================================================
// 1. SETTINGS
// ============================================================
const PORT = Number(process.env.PORT) || 3000;
const SITE_DIR = path.join(__dirname, '..');                 // the folder that holds index.html
const DATA_FILE = path.join(__dirname, 'data', 'appointments.json');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';           // empty = admin list switched off
const TELEGRAM = telegram.configFromEnv();                   // null = Telegram alerts switched off
const MAX_BODY_BYTES = 10 * 1024;                            // a booking is tiny; refuse anything over 10 KB
const RATE_LIMIT = { max: 5, windowMs: 10 * 60 * 1000 };     // 5 booking attempts per IP per 10 minutes

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

// ============================================================
// Small helpers
// ============================================================
function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

// An Error that also carries the HTTP status code to answer with.
function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

// A Date -> "2026-12-19", using the server's local calendar.
function ymd(date) {
  return date.getFullYear() + '-' +
    String(date.getMonth() + 1).padStart(2, '0') + '-' +
    String(date.getDate()).padStart(2, '0');
}

// ============================================================
// 2. STATIC FILE SERVING
// ============================================================
async function serveStatic(req, res, urlPath) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' });
  }
  if (urlPath.endsWith('/')) urlPath += 'index.html';

  const file = path.join(SITE_DIR, urlPath);                 // join also resolves "..", so check where it landed
  const parts = path.relative(SITE_DIR, file).split(path.sep);
  // Windows ignores case and trailing dots/spaces, so "SERVER." means "server" there. Compare cleaned names.
  const clean = parts.map((p) => p.toLowerCase().replace(/[. ]+$/, ''));
  const forbidden =
    !file.startsWith(SITE_DIR + path.sep) ||                 // escaped the site folder ("/../secret")
    parts.some((p) => p.startsWith('.') || p.includes(':')) || // hidden files (.git, .env) and odd Windows names
    clean[0] === 'server' ||                                 // the server's own code and data
    !TYPES[path.extname(file).toLowerCase()];                // only file types on the list above
  if (forbidden) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden');
  }

  try {
    const data = await fsp.readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
}

// ============================================================
// 3. READING A POST BODY (JSON, size-limited)
// ============================================================
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      return reject(httpError(415, 'Send the booking as JSON'));
    }
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {             // the body arrives in pieces ("chunks")
      if (tooBig) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooBig = true;
        reject(httpError(413, 'Request too large'));
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      if (tooBig) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(httpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

// ============================================================
// 4. VALIDATION: see validate.js
// ============================================================

// ============================================================
// 5. RATE LIMIT: at most RATE_LIMIT.max attempts per IP per window
// ============================================================
const hits = new Map();   // ip -> { count, resetAt }

function checkRateLimit(ip) {
  const now = Date.now();
  let entry = hits.get(ip);
  if (!entry || now >= entry.resetAt) {           // first visit, or the old window ran out
    entry = { count: 0, resetAt: now + RATE_LIMIT.windowMs };
    hits.set(ip, entry);
  }
  entry.count++;
  return { allowed: entry.count <= RATE_LIMIT.max, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
}

// Forget expired entries once a minute, so the Map doesn't grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of hits) if (now >= entry.resetAt) hits.delete(ip);
}, 60 * 1000).unref();   // unref: this timer alone won't keep Node running

// ============================================================
// 6. FILE-BASED DATABASE: one JSON file, one writer at a time
// ============================================================
async function loadAppointments() {
  try {
    return JSON.parse(await fsp.readFile(DATA_FILE, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];        // no file yet = no bookings yet
    if (err instanceof SyntaxError) {
      // Node's JSON error can quote nearby text, phone numbers included, so don't pass its message on
      throw new Error('server/data/appointments.json is damaged (not valid JSON). Restore it from a backup.');
    }
    throw err;                                   // a broken file is an error, never "start empty"
  }
}

async function saveAppointments(list) {
  await fsp.mkdir(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(list, null, 2));
  await fsp.rename(tmp, DATA_FILE);              // swap in the finished file, so a crash can't leave half a file
}

// Run fn only after every earlier fn has finished, like a queue at a counter.
let dbQueue = Promise.resolve();
function withDbLock(fn) {
  const run = dbQueue.then(fn);
  dbQueue = run.catch(() => {});                 // one failed job must not block the jobs behind it
  return run;
}

// APT-261219-K7Q2M (same shape as the page's demo IDs)
function makeAppointmentId(dateStr) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) code += chars[crypto.randomInt(chars.length)];
  return 'APT-' + dateStr.slice(2).replace(/-/g, '') + '-' + code;
}

// ============================================================
// 7. POST /api/appointments: a patient books a slot
// ============================================================
async function handleBooking(req, res) {
  // req.socket.remoteAddress is the real connection. Headers like X-Forwarded-For can be typed by anyone,
  // so trust them only behind a proxy you run yourself.
  const ip = req.socket.remoteAddress || 'unknown';

  const limit = checkRateLimit(ip);                // cheapest check first: before reading the body
  if (!limit.allowed) {
    return sendJson(res, 429, { error: 'Too many booking attempts. Please try again later or call the clinic.' },
      { 'Retry-After': String(limit.retryAfterSec) });
  }

  const body = await readJsonBody(req);

  // Honeypot: "website" is hidden from people, so only a bot fills it in.
  // Answer exactly like a real success, so the bot learns nothing, but save nothing.
  if (body && typeof body === 'object' && body.website) {
    console.warn(`Honeypot caught a bot from ${ip}`);
    return sendJson(res, 201, { id: makeAppointmentId(ymd(new Date())) });
  }

  const { errors, booking } = validateBooking(body);
  if (errors.length) return sendJson(res, 400, { error: errors[0], errors });

  const saved = await withDbLock(async () => {
    const list = await loadAppointments();
    const taken = list.some((a) => a.doctor === booking.doctor && a.date === booking.date && a.time === booking.time);
    if (taken) throw httpError(409, 'Sorry, that slot was just booked. Please pick another time.');

    let id;
    do { id = makeAppointmentId(booking.date); } while (list.some((a) => a.id === id));
    const record = { id, ...booking, createdAt: new Date().toISOString() };
    list.push(record);
    await saveAppointments(list);
    return record;
  });

  console.log(`Booked ${saved.id}`);                // log the ID only: names and phone numbers are patient data
  sendJson(res, 201, { id: saved.id });

  // The booking is already saved and answered, so the patient never waits for Telegram.
  // sendBookingAlert never rejects: a failure is logged (without secrets) and the booking stands.
  if (TELEGRAM) telegram.sendBookingAlert(saved, { config: TELEGRAM });
}

// ============================================================
// 8. GET /api/appointments: the admin list
// ============================================================
function isAdmin(req) {
  const match = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!match) return false;
  // Hash both sides so they're the same length, then compare in constant time,
  // so the response time doesn't leak how many characters were right.
  const given = crypto.createHash('sha256').update(match[1]).digest();
  const real = crypto.createHash('sha256').update(ADMIN_TOKEN).digest();
  return crypto.timingSafeEqual(given, real);
}

async function handleAdminList(req, res) {
  if (!ADMIN_TOKEN) return sendJson(res, 503, { error: 'The admin list is switched off (no ADMIN_TOKEN set).' });
  if (!isAdmin(req)) return sendJson(res, 401, { error: 'Admin token required' }, { 'WWW-Authenticate': 'Bearer' });

  const list = await withDbLock(loadAppointments);  // wait for any write in progress
  list.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  sendJson(res, 200, { count: list.length, appointments: list });
}

// ============================================================
// 9. THE ROUTER: every request starts here
// ============================================================
const server = http.createServer(async (req, res) => {
  try {
    let urlPath;
    try {
      urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      return sendJson(res, 400, { error: 'Bad URL' });   // e.g. a broken "%" escape
    }

    if (urlPath === '/api/appointments') {
      if (req.method === 'POST') return await handleBooking(req, res);
      if (req.method === 'GET') return await handleAdminList(req, res);
      return sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST' });
    }
    if (urlPath.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found' });

    return await serveStatic(req, res, urlPath);
  } catch (err) {
    if (res.headersSent) return res.end();
    if (err.status) {
      // Errors we threw on purpose (400, 409, 413, 415). After 413 the rest of the body is unread, so close.
      return sendJson(res, err.status, { error: err.message }, err.status === 413 ? { Connection: 'close' } : {});
    }
    console.error(err);                            // a real bug: log it, but don't show details to the visitor
    sendJson(res, 500, { error: 'Something went wrong on our side. Please call the clinic.' });
  }
});

server.listen(PORT, () => {
  console.log(`Clinic site on http://localhost:${PORT}`);
  console.log(ADMIN_TOKEN ? 'Admin list is ON (GET /api/appointments with the token).' : 'Admin list is OFF (set ADMIN_TOKEN to turn it on).');
  console.log(TELEGRAM ? 'Telegram alerts are ON.' : 'Telegram alerts are OFF (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to turn them on).');
});
