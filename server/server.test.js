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
async function startServer(t, { adminToken = ADMIN_TOKEN } = {}) {
  const site = fs.mkdtempSync(path.join(os.tmpdir(), 'clinic-test-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.kill()) await new Promise((done) => child.once('exit', done));
    fs.rmSync(site, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(site, 'server'));
  for (const file of ['server.js', 'validate.js']) {
    fs.copyFileSync(path.join(__dirname, file), path.join(site, 'server', file));
  }
  fs.writeFileSync(path.join(site, 'index.html'), '<h1>Test clinic</h1>');

  const port = await freePort();
  child = spawn(process.execPath, [path.join(site, 'server', 'server.js')], {
    env: { ...process.env, PORT: String(port), ADMIN_TOKEN: adminToken },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let problems = '';
  child.stderr.on('data', (text) => { problems += text; });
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
