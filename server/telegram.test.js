// server/telegram.test.js: tests for the Telegram alert, with a pretend fetch (nothing goes online).
//
//   Run from the clinic-site folder:   node --test server/telegram.test.js

'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { sendBookingAlert, bookingMessage, configFromEnv } = require('./telegram.js');

const CONFIG = { token: '123456789:secret-token', chatId: '42', apiBase: 'https://api.telegram.org' };
const BOOKING = { id: 'APT-261230-ABCDE', name: 'Asha Rao', doctor: 'Dr. Doctor Name', date: '2026-12-30', time: '10:00', mobile: '9876543210' };

// A logger that remembers what was logged, so tests can check it holds no secrets.
function fakeLogger() {
  const lines = [];
  const log = (...args) => lines.push(args.join(' '));
  return { lines, error: log, warn: log, log };
}

describe('message text', () => {
  test('has name, doctor, date and the last 4 digits only', () => {
    assert.equal(bookingMessage(BOOKING), 'New enquiry: Asha Rao, Dr. Doctor Name, 2026-12-30 (mobile ending 3210)');
  });
  test('leaves the mobile out when it has fewer than 4 digits', () => {
    assert.equal(bookingMessage({ ...BOOKING, mobile: '' }), 'New enquiry: Asha Rao, Dr. Doctor Name, 2026-12-30');
  });
});

describe('settings', () => {
  test('are off without both token and chat ID', () => {
    assert.equal(configFromEnv({}), null);
    assert.equal(configFromEnv({ TELEGRAM_BOT_TOKEN: 'x' }), null);
    assert.equal(configFromEnv({ TELEGRAM_CHAT_ID: '42' }), null);
  });
  test('use the real Telegram address by default', () => {
    assert.deepEqual(configFromEnv({ TELEGRAM_BOT_TOKEN: 'x', TELEGRAM_CHAT_ID: '42' }),
      { token: 'x', chatId: '42', apiBase: 'https://api.telegram.org' });
  });
});

describe('sending', () => {
  test('posts plain text to sendMessage and returns true', async () => {
    let call;
    const ok = await sendBookingAlert(BOOKING, {
      config: CONFIG,
      fetchImpl: async (url, init) => { call = { url, init }; return new Response('{"ok":true}', { status: 200 }); },
    });
    assert.equal(ok, true);
    assert.equal(call.url, 'https://api.telegram.org/bot123456789:secret-token/sendMessage');
    assert.deepEqual(JSON.parse(call.init.body), { chat_id: '42', text: bookingMessage(BOOKING) });
    assert.ok(call.init.signal instanceof AbortSignal);
  });

  test('does nothing when alerts are off', async () => {
    let called = false;
    const ok = await sendBookingAlert(BOOKING, { config: null, fetchImpl: async () => { called = true; } });
    assert.equal(ok, false);
    assert.equal(called, false);
  });
});

describe('failures: never throws, logs without secrets', () => {
  // Runs a failing send with 1 ms waits between tries. Returns the one log line and how many tries were made.
  async function failWith(fetchImpl, timeoutMs) {
    const logger = fakeLogger();
    let calls = 0;
    const counted = (...args) => { calls++; return fetchImpl(...args); };
    const ok = await sendBookingAlert(BOOKING, { config: CONFIG, fetchImpl: counted, logger, timeoutMs, baseDelayMs: 1 });
    assert.equal(ok, false);
    assert.equal(logger.lines.length, 1, 'one log line for the final failure, not one per try');
    assert.doesNotMatch(logger.lines[0], /secret-token|Asha|9876543210|api\.telegram\.org/);
    return { line: logger.lines[0], calls };
  }

  test('an HTTP 4xx error from Telegram: no retry', async () => {
    const { line, calls } = await failWith(async () =>
      new Response('{"ok":false,"description":"Unauthorized"}', { status: 401 }));
    assert.equal(line, 'Telegram alert failed for APT-261230-ABCDE: HTTP 401 (Unauthorized)');
    assert.equal(calls, 1);
  });

  test('an HTTP 5xx error every time: 3 tries, then logged', async () => {
    const { line, calls } = await failWith(async () =>
      new Response('{"ok":false,"description":"Internal Server Error"}', { status: 500 }));
    assert.equal(line, 'Telegram alert failed for APT-261230-ABCDE: HTTP 500 (Internal Server Error)');
    assert.equal(calls, 3);
  });

  test('a network error, even one whose message holds the URL: 3 tries, then logged', async () => {
    const { line, calls } = await failWith(async (url) => {
      throw new TypeError(`fetch failed for ${url}`, { cause: Object.assign(new Error(`connect ${url}`), { code: 'ENOTFOUND' }) });
    });
    assert.equal(line, 'Telegram alert failed for APT-261230-ABCDE: network error ENOTFOUND');
    assert.equal(calls, 3);
  });

  test('no answer before the timeout: each try times out, 3 tries, then logged', async () => {
    const started = Date.now();
    // A Telegram that never answers: each request ends only when its timeout aborts it
    const { line, calls } = await failWith((url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    }), 100);
    assert.equal(line, 'Telegram alert failed for APT-261230-ABCDE: no answer within 0.1 s');
    assert.equal(calls, 3);
    assert.ok(Date.now() - started < 2000, 'should give up after 3 short timeouts, not later');
  });

  test('uses a 5 second timeout per try and 3 tries by default', () => {
    assert.equal(require('./telegram.js').DEFAULT_TIMEOUT_MS, 5000);
    assert.equal(require('./telegram.js').DEFAULT_TRIES, 3);
  });
});

describe('retrying', () => {
  test('a 503, then success: sent on the second try, nothing logged', async () => {
    const logger = fakeLogger();
    const answers = [503, 200];
    let calls = 0;
    const ok = await sendBookingAlert(BOOKING, {
      config: CONFIG, logger, baseDelayMs: 1,
      fetchImpl: async () => new Response('{}', { status: answers[calls++] }),
    });
    assert.equal(ok, true);
    assert.equal(calls, 2);
    assert.deepEqual(logger.lines, []);
  });

  test('a timed-out try is retried, and the retry succeeds', async () => {
    let calls = 0;
    const ok = await sendBookingAlert(BOOKING, {
      config: CONFIG, logger: fakeLogger(), baseDelayMs: 1, timeoutMs: 50,
      fetchImpl: (url, { signal }) => (++calls === 1
        ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
        : Promise.resolve(new Response('{}', { status: 200 }))),
    });
    assert.equal(ok, true);
    assert.equal(calls, 2);
  });
});
