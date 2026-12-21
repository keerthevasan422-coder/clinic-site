// server/server.test.js: API tests. They start the real server and send it real HTTP requests.
//
//   Run from the clinic-site folder:   node --test server/server.test.js
//
// Every test gets its own server on a random free port, running from a copy in a temporary folder.
// So your real bookings are never touched, and one test can't use up another's rate limit.

'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ADMIN_TOKEN = 'token-for-tests-only';

// Ask the system for a free port, then release it for our server to use.
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().once('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// Starts a server for one test and returns its URL. t.after shuts it down even if the test fails.
// env adds settings; output (an object) collects what the server prints, in output.stdout and output.stderr.
async function startServer(t, { adminToken = ADMIN_TOKEN, env = {}, output = {} } = {}) {
  const site = fs.mkdtempSync(path.join(os.tmpdir(), 'clinic-test-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.kill()) await new Promise((done) => child.once('exit', done));
    fs.rmSync(site, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(site, 'server'));
  for (const file of ['server.js', 'validate.js', 'telegram.js', 'fetch-with-retry.js']) {
    fs.copyFileSync(path.join(__dirname, file), path.join(site, 'server', file));
  }
  fs.writeFileSync(path.join(site, 'index.html'), '<h1>Test clinic</h1>');

  const port = await freePort();
  child = spawn(process.execPath, [path.join(site, 'server', 'server.js')], {
    env: {
      ...process.env,
      // Never reach the real Telegram from a test, even if your shell has these set
      TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '', TELEGRAM_API_BASE: '',
      PORT: String(port), ADMIN_TOKEN: adminToken, ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let problems = '';
  output.stdout = '';
  output.stderr = '';
  child.stderr.on('data', (text) => { problems += text; output.stderr += text; });
  child.stdout.on('data', (text) => { output.stdout += text; });
  await new Promise((ready, reject) => {
    child.stdout.on('data', (text) => { if (String(text).includes('Clinic site on')) ready(); });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`The server stopped early (${code}): ${problems}`)));
  });
  return `http://localhost:${port}`;
}

// The server uses the real clock, so book a day that is always allowed: the day after tomorrow.
function validBooking(changes) {
  const d = new Date();
  d.setDate(d.getDate() + 2);
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return { name: 'Asha Rao', mobile: '9876543210', doctor: 'Dr. Doctor Name', date, time: '10:00', consent: true, ...changes };
}

function post(url, body, contentType = 'application/json') {
  return fetch(`${url}/api/appointments`, {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function getList(url, token) {
  return fetch(`${url}/api/appointments`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
}

async function savedBookings(url) {
  return (await (await getList(url, ADMIN_TOKEN)).json()).appointments;
}

describe('booking an appointment', { timeout: 60000 }, () => {
  test('answers a valid booking with 201 and an appointment ID', async (t) => {
    const url = await startServer(t);
    const res = await post(url, validBooking());
    assert.equal(res.status, 201);
    assert.match((await res.json()).id, /^APT-\d{6}-[A-Z2-9]{5}$/);
  });

  test('saves the cleaned-up booking', async (t) => {
    const url = await startServer(t);
    const sent = validBooking({ name: '  Asha   Rao ', mobile: '+91 98765 43210' });
    const { id } = await (await post(url, sent)).json();
    const [{ createdAt, ...saved }] = await savedBookings(url);
    assert.deepEqual(saved, { id, doctor: sent.doctor, date: sent.date, time: sent.time, name: 'Asha Rao', mobile: '9876543210' });
  });

  test('refuses a slot that is already booked with 409', async (t) => {
    const url = await startServer(t);
    await post(url, validBooking());
    const res = await post(url, validBooking({ name: 'Second Patient' }));
    assert.equal(res.status, 409);
  });

  test('lets the same time be booked with a different doctor', async (t) => {
    const url = await startServer(t);
    await post(url, validBooking());
    const res = await post(url, validBooking({ doctor: 'Dr. Second Doctor' }));
    assert.equal(res.status, 201);
  });

  test('gives a slot to only one of several patients who book at the same moment', async (t) => {
    const url = await startServer(t);
    const replies = await Promise.all([1, 2, 3, 4].map(() => post(url, validBooking())));
    assert.deepEqual(replies.map((r) => r.status).sort(), [201, 409, 409, 409]);
  });
});

describe('refusing bad requests', { timeout: 60000 }, () => {
  test('answers an invalid booking with 400 and a list of errors', async (t) => {
    const url = await startServer(t);
    const res = await post(url, {});
    const reply = await res.json();
    assert.equal(res.status, 400);
    assert.ok(reply.errors.length > 1);
    assert.equal(reply.error, reply.errors[0]);
  });

  test('does not save an invalid booking', async (t) => {
    const url = await startServer(t);
    await post(url, validBooking({ doctor: 'Dr. Nobody' }));
    assert.deepEqual(await savedBookings(url), []);
  });

  test('answers broken JSON with 400', async (t) => {
    const url = await startServer(t);
    assert.equal((await post(url, '{"name":')).status, 400);
  });

  test('answers a body that is not sent as JSON with 415', async (t) => {
    const url = await startServer(t);
    assert.equal((await post(url, validBooking(), 'text/plain')).status, 415);
  });

  test('answers a body over 10 KB with 413', async (t) => {
    const url = await startServer(t);
    assert.equal((await post(url, validBooking({ name: 'x'.repeat(11 * 1024) }))).status, 413);
  });

  test('blocks the sixth booking attempt with 429 and says when to retry', async (t) => {
    const url = await startServer(t);
    for (let i = 0; i < 5; i++) assert.equal((await post(url, {})).status, 400);
    const res = await post(url, {});
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get('retry-after')) > 0);
  });

  test('answers an unsupported method with 405', async (t) => {
    const url = await startServer(t);
    const res = await fetch(`${url}/api/appointments`, { method: 'DELETE' });
    assert.equal(res.status, 405);
  });

  test('answers an unknown API address with 404', async (t) => {
    const url = await startServer(t);
    assert.equal((await fetch(`${url}/api/nothing-here`)).status, 404);
  });
});

describe('filled honeypot', { timeout: 60000 }, () => {
  const spam = () => validBooking({ website: 'http://spam.example' });

  test('looks like a real booking to the bot', async (t) => {
    const url = await startServer(t);
    const res = await post(url, spam());
    assert.equal(res.status, 201);
    assert.match((await res.json()).id, /^APT-\d{6}-[A-Z2-9]{5}$/);
  });

  test('saves nothing', async (t) => {
    const url = await startServer(t);
    await post(url, spam());
    assert.deepEqual(await savedBookings(url), []);
  });
});

describe('admin list', { timeout: 60000 }, () => {
  test('shows the bookings to someone with the right token', async (t) => {
    const url = await startServer(t);
    await post(url, validBooking());
    const res = await getList(url, ADMIN_TOKEN);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).count, 1);
  });

  test('refuses a request without a token with 401', async (t) => {
    const url = await startServer(t);
    assert.equal((await getList(url)).status, 401);
  });

  test('refuses a wrong token with 401', async (t) => {
    const url = await startServer(t);
    assert.equal((await getList(url, 'wrong')).status, 401);
  });

  test('is switched off with 503 when no admin token is set', async (t) => {
    const url = await startServer(t, { adminToken: '' });
    assert.equal((await getList(url, 'anything')).status, 503);
  });
});

describe('website files', { timeout: 60000 }, () => {
  test('sends the home page', async (t) => {
    const url = await startServer(t);
    const res = await fetch(url);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Test clinic/);
  });

  test('never sends the server\'s own code', async (t) => {
    const url = await startServer(t);
    assert.equal((await fetch(`${url}/server/server.js`)).status, 403);
  });
});

// ------------------------------------------------------------
// Telegram alerts, against a fake Telegram on localhost
// ------------------------------------------------------------
const http = require('node:http');
const BOT_TOKEN = '123456789:fake-token-for-tests-only';

// A fake Telegram that remembers what it was sent. statuses can be one status for every request,
// or a list: one per request, repeating the last one when the list runs out.
async function startFakeTelegram(t, statuses) {
  const list = [].concat(statuses);
  const received = [];
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({ url: req.url, body: JSON.parse(body) });
      const status = list[Math.min(received.length, list.length) - 1];
      res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify(status === 200 ? { ok: true } : { ok: false, description: 'Bad Request: chat not found' }));
    });
  });
  await new Promise((ready) => fake.listen(0, ready));
  t.after(() => new Promise((done) => { fake.closeAllConnections(); fake.close(done); }));
  return { base: `http://localhost:${fake.address().port}`, received };
}

function telegramEnv(base) {
  return { TELEGRAM_BOT_TOKEN: BOT_TOKEN, TELEGRAM_CHAT_ID: '42', TELEGRAM_API_BASE: base };
}

// Wait until check() is true, for up to 10 seconds (the server waits 1 s + 2 s between Telegram tries).
async function eventually(check) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(check(), 'gave up waiting');
}

describe('Telegram alert', { timeout: 60000 }, () => {
  test('sends name, doctor, date and only the last 4 digits of the mobile', async (t) => {
    const telegram = await startFakeTelegram(t, 200);
    const url = await startServer(t, { env: telegramEnv(telegram.base) });
    const booking = validBooking();
    assert.equal((await post(url, booking)).status, 201);

    await eventually(() => telegram.received.length === 1);
    const [{ url: path, body }] = telegram.received;
    assert.equal(path, `/bot${BOT_TOKEN}/sendMessage`);
    assert.equal(body.chat_id, '42');
    assert.equal(body.text, `New enquiry: Asha Rao, Dr. Doctor Name, ${booking.date} (mobile ending 3210)`);
    assert.doesNotMatch(JSON.stringify(body), /98765/);
  });

  test('still saves the booking and answers 201 when Telegram refuses it', async (t) => {
    const telegram = await startFakeTelegram(t, 400);
    const output = {};
    const url = await startServer(t, { env: telegramEnv(telegram.base), output });
    const res = await post(url, validBooking());
    assert.equal(res.status, 201);
    const { id } = await res.json();

    await eventually(() => output.stderr.includes('Telegram alert failed'));
    assert.match(output.stderr, new RegExp(`Telegram alert failed for ${id}: HTTP 400 \\(Bad Request: chat not found\\)`));
    assert.doesNotMatch(output.stderr, /fake-token|Asha|9876543210/);
    assert.equal((await savedBookings(url)).length, 1);
    assert.equal(telegram.received.length, 1, 'a 400 is not retried');
  });

  test('retries when Telegram has a temporary problem, without making the patient wait', async (t) => {
    const telegram = await startFakeTelegram(t, [503, 200]);
    const output = {};
    const url = await startServer(t, { env: telegramEnv(telegram.base), output });
    const started = Date.now();
    const res = await post(url, validBooking());
    assert.equal(res.status, 201);
    assert.ok(Date.now() - started < 900, 'the reply should not wait for the 1 s retry');

    await eventually(() => telegram.received.length === 2);
    assert.deepEqual(telegram.received[0].body, telegram.received[1].body);   // the same message, sent again
    await new Promise((r) => setTimeout(r, 200));
    assert.doesNotMatch(output.stderr, /Telegram alert failed/);
  });

  test('still saves the booking and answers 201 when Telegram cannot be reached', async (t) => {
    const output = {};
    const closedPort = await freePort();             // nothing is listening here
    const url = await startServer(t, { env: telegramEnv(`http://localhost:${closedPort}`), output });
    const res = await post(url, validBooking());
    assert.equal(res.status, 201);

    await eventually(() => output.stderr.includes('Telegram alert failed'));
    assert.match(output.stderr, /network error ECONNREFUSED/);
    assert.doesNotMatch(output.stderr, /fake-token|Asha|9876543210/);
    assert.equal((await savedBookings(url)).length, 1);
  });

  test('is off, and says so, when the token is not set', async (t) => {
    const output = {};
    const url = await startServer(t, { output });
    assert.equal((await post(url, validBooking())).status, 201);
    assert.match(output.stdout, /Telegram alerts are OFF/);
  });
});
