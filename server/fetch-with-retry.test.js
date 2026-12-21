// server/fetch-with-retry.test.js: tests for fetchWithRetry against a fake server on localhost.
//
//   Run from the clinic-site folder:   node --test server/fetch-with-retry.test.js
//
// The fake server follows a script: one entry per request it receives, either an HTTP status
// or 'drop' (close the connection without answering, which fetch sees as a network error).
// Most tests shorten the waits to a few milliseconds with baseDelayMs.

'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { fetchWithRetry, shouldRetryStatus, BASE_DELAY_MS } = require('./fetch-with-retry.js');

const FAST = { baseDelayMs: 10 };

async function startFake(t, script) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({ at: Date.now(), method: req.method, body });
      const step = script[Math.min(requests.length, script.length) - 1];   // repeat the last step if we run out
      if (step === 'drop') return req.socket.destroy();
      if (step === 'hang') return;                    // never answer
      res.writeHead(step, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.end(`answer ${requests.length}: ${step}`);
    });
  });
  await new Promise((ready) => server.listen(0, ready));
  t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  return { url: `http://localhost:${server.address().port}/`, requests };
}

describe('when to retry', () => {
  test('retries 429 and every 5xx, nothing else', () => {
    for (const s of [429, 500, 502, 503, 504, 599]) assert.equal(shouldRetryStatus(s), true, String(s));
    for (const s of [200, 201, 301, 400, 401, 403, 404, 409, 413, 422]) assert.equal(shouldRetryStatus(s), false, String(s));
  });
});

describe('fetchWithRetry', () => {
  test('returns at once when the first answer is fine', async (t) => {
    const fake = await startFake(t, [200]);
    const res = await fetchWithRetry(fake.url, {}, 3, FAST);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'answer 1: 200');
    assert.equal(fake.requests.length, 1);
  });

  test('retries 5xx until it works', async (t) => {
    const fake = await startFake(t, [503, 500, 200]);
    const res = await fetchWithRetry(fake.url, {}, 3, FAST);
    assert.equal(res.status, 200);
    assert.equal(fake.requests.length, 3);
  });

  test('retries 429 Too Many Requests', async (t) => {
    const fake = await startFake(t, [429, 200]);
    const res = await fetchWithRetry(fake.url, {}, 3, FAST);
    assert.equal(res.status, 200);
    assert.equal(fake.requests.length, 2);
  });

  test('retries a network error (connection closed without an answer)', async (t) => {
    const fake = await startFake(t, ['drop', 200]);
    const res = await fetchWithRetry(fake.url, {}, 3, FAST);
    assert.equal(res.status, 200);
    assert.equal(fake.requests.length, 2);
  });

  for (const status of [400, 401, 403, 404, 422]) {
    test(`does not retry ${status}: returns it after one request`, async (t) => {
      const fake = await startFake(t, [status, 200]);
      const res = await fetchWithRetry(fake.url, {}, 3, FAST);
      assert.equal(res.status, status);
      assert.equal(fake.requests.length, 1);
    });
  }

  test('after the last try, returns the last failed answer instead of throwing', async (t) => {
    const fake = await startFake(t, [500]);
    const res = await fetchWithRetry(fake.url, {}, 3, FAST);
    assert.equal(res.status, 500);
    assert.equal(await res.text(), 'answer 3: 500');
    assert.equal(fake.requests.length, 3);                // exactly `tries` requests, never a 4th
  });

  test('throws the network error when every try gets no answer', async (t) => {
    const fake = await startFake(t, ['drop']);
    await assert.rejects(fetchWithRetry(fake.url, {}, 3, FAST), TypeError);
    assert.equal(fake.requests.length, 3);
  });

  test('tries = 1 means no retries', async (t) => {
    const fake = await startFake(t, [503, 200]);
    const res = await fetchWithRetry(fake.url, {}, 1, FAST);
    assert.equal(res.status, 503);
    assert.equal(fake.requests.length, 1);
  });

  test('sends the same method and body on every try', async (t) => {
    const fake = await startFake(t, [502, 502, 200]);
    await fetchWithRetry(fake.url, { method: 'POST', body: '{"hello":"world"}' }, 3, FAST);
    assert.deepEqual(fake.requests.map((r) => [r.method, r.body]), Array(3).fill(['POST', '{"hello":"world"}']));
  });

  test('refuses a tries value that is not a whole number of 1 or more', async () => {
    for (const tries of [0, -1, 1.5, '3']) {
      await assert.rejects(fetchWithRetry('http://localhost:1/', {}, tries), RangeError);
    }
  });
});

describe('backoff', () => {
  test('starts from a 1 s wait by default', () => {
    assert.equal(BASE_DELAY_MS, 1000);
  });

  test('doubles the wait each time (scaled down: 100, 200, 400 ms)', async (t) => {
    const fake = await startFake(t, [503, 503, 503, 200]);
    const res = await fetchWithRetry(fake.url, {}, 4, { baseDelayMs: 100 });
    assert.equal(res.status, 200);
    const gaps = fake.requests.slice(1).map((r, i) => r.at - fake.requests[i].at);
    // Timers never fire early; allow up to 150 ms late for a busy machine
    [100, 200, 400].forEach((wait, i) => {
      assert.ok(gaps[i] >= wait - 5 && gaps[i] < wait + 150, `wait ${i + 1} was ${gaps[i]} ms, expected about ${wait}`);
    });
  });

  test('uses the real 1 s and 2 s waits with the defaults', { timeout: 10000 }, async (t) => {
    const fake = await startFake(t, [503, 503, 200]);
    const started = Date.now();
    const res = await fetchWithRetry(fake.url);
    assert.equal(res.status, 200);
    const took = Date.now() - started;
    assert.ok(took >= 2990 && took < 4000, `took ${took} ms, expected about 3000 (1 s + 2 s)`);
  });

  test('attemptTimeoutMs gives up on a silent try and retries it', async (t) => {
    const fake = await startFake(t, ['hang', 200]);
    const res = await fetchWithRetry(fake.url, {}, 3, { attemptTimeoutMs: 100, baseDelayMs: 10 });
    assert.equal(res.status, 200);
    assert.equal(fake.requests.length, 2);
  });

  test('attemptTimeoutMs on every try ends with a TimeoutError after the last try', async (t) => {
    const fake = await startFake(t, ['hang']);
    await assert.rejects(fetchWithRetry(fake.url, {}, 3, { attemptTimeoutMs: 100, baseDelayMs: 10 }), { name: 'TimeoutError' });
    assert.equal(fake.requests.length, 3);
  });

  test('stops waiting at once when the signal is aborted', async (t) => {
    const fake = await startFake(t, [503, 200]);
    const started = Date.now();
    await assert.rejects(
      fetchWithRetry(fake.url, { signal: AbortSignal.timeout(150) }, 3, { baseDelayMs: 5000 }),
      { name: 'TimeoutError' },
    );
    assert.ok(Date.now() - started < 1000, 'should not sit out the 5 s wait');
    assert.equal(fake.requests.length, 1);
  });
});
