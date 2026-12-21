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
  async function failWith(fetchImpl, timeoutMs) {
    const logger = fakeLogger();
    const ok = await sendBookingAlert(BOOKING, { config: CONFIG, fetchImpl, logger, timeoutMs });
    assert.equal(ok, false);
    assert.equal(logger.lines.length, 1);
    assert.doesNotMatch(logger.lines[0], /secret-token|Asha|9876543210|api\.telegram\.org/);
    return logger.lines[0];
  }

  test('an HTTP error from Telegram', async () => {
    const line = await failWith(async () =>
      new Response('{"ok":false,"description":"Unauthorized"}', { status: 401 }));
    assert.equal(line, 'Telegram alert failed for APT-261230-ABCDE: HTTP 401 (Unauthorized)');
  });

  test('a network error, even one whose message holds the URL', async () => {
    const line = await failWith(async (url) => {
      throw new TypeError(`fetch failed for ${url}`, { cause: Object.assign(new Error(`connect ${url}`), { code: 'ENOTFOUND' }) });
    });
    assert.equal(line, 'Telegram alert failed for APT-261230-ABCDE: network error ENOTFOUND');
  });

  test('no answer before the timeout', async () => {
    const started = Date.now();
    // A Telegram that never answers: the request ends only when the timeout aborts it
    const line = await failWith((url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    }), 100);
    assert.equal(line, 'Telegram alert failed for APT-261230-ABCDE: no answer within 0.1 s');
    assert.ok(Date.now() - started < 2000, 'should give up at the timeout, not later');
  });

  test('uses a 5 second timeout by default', () => {
    assert.equal(require('./telegram.js').DEFAULT_TIMEOUT_MS, 5000);
  });
});
