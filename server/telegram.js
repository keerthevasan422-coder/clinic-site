// server/telegram.js: tells the clinic's Telegram chat about a new booking.
//
//   sendBookingAlert(booking, options) -> Promise<boolean>   (true = Telegram accepted the message)
//
// It never throws and never rejects: a Telegram problem must not lose or fail a booking.
// Failures are logged with the booking ID and a short reason only. The bot token is part of the
// request URL, so neither the URL nor raw error text is ever logged.
//
// A temporary problem (no answer, 429, 5xx) is tried up to 3 times, waiting 1 s and then 2 s
// between tries (see fetch-with-retry.js). Each try gives up after 5 s. A 4xx like a wrong token
// or chat ID is not retried. If a try reached Telegram but its answer was lost, a retry can
// send the alert twice: a rare duplicate is better than a missed booking.

'use strict';

const { fetchWithRetry } = require('./fetch-with-retry.js');

const DEFAULT_TIMEOUT_MS = 5000;                   // per try
const DEFAULT_TRIES = 3;
const DEFAULT_API_BASE = 'https://api.telegram.org';

// "New enquiry: Asha Rao, Dr. Doctor Name, 2026-12-30 (mobile ending 3210)"
// Only the last 4 digits of the mobile number go into the message.
function bookingMessage(booking) {
  const last4 = String(booking.mobile || '').replace(/\D/g, '').slice(-4);
  const ending = last4.length === 4 ? ` (mobile ending ${last4})` : '';
  return `New enquiry: ${booking.name}, ${booking.doctor}, ${booking.date}${ending}`;
}

// Settings come from environment variables. Returns null when alerts are switched off.
function configFromEnv(env = process.env) {
  const token = (env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (env.TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId) return null;
  // TELEGRAM_API_BASE exists for the tests (a fake Telegram on localhost). Leave it unset in real use.
  const apiBase = (env.TELEGRAM_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, '');
  return { token, chatId, apiBase };
}

// A short, secret-free reason for the log: "HTTP 401", "TimeoutError", "ECONNREFUSED", ...
function failureReason(err, timeoutMs) {
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return `no answer within ${timeoutMs / 1000} s`;
  const code = err && err.cause && err.cause.code;
  if (typeof code === 'string' && /^[A-Z_]+$/.test(code)) return `network error ${code}`;
  return (err && typeof err.name === 'string') ? err.name : 'unknown error';
}

async function sendBookingAlert(booking, {
  config = configFromEnv(),
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  tries = DEFAULT_TRIES,
  baseDelayMs,                                     // for tests: shorter waits between tries
  logger = console,
} = {}) {
  if (!config) return false;                       // alerts are off: nothing to do

  const id = booking && booking.id ? booking.id : 'unknown booking';
  try {
    const res = await fetchWithRetry(`${config.apiBase}/bot${config.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Plain text (no parse_mode), so a name with * or _ or < can't break the message
      body: JSON.stringify({ chat_id: config.chatId, text: bookingMessage(booking) }),
    }, tries, { attemptTimeoutMs: timeoutMs, baseDelayMs, fetchImpl });   // each try gives up after timeoutMs
    if (res.ok) return true;
    // Telegram's own error text ("Bad Request: chat not found") never contains the token
    let detail = '';
    try { detail = String((await res.json()).description || '').slice(0, 200); } catch { /* not JSON */ }
    logger.error(`Telegram alert failed for ${id}: HTTP ${res.status}${detail ? ` (${detail})` : ''}`);
    return false;
  } catch (err) {
    logger.error(`Telegram alert failed for ${id}: ${failureReason(err, timeoutMs)}`);
    return false;
  }
}

module.exports = { sendBookingAlert, bookingMessage, configFromEnv, DEFAULT_TIMEOUT_MS, DEFAULT_TRIES };
