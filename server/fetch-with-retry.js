// server/fetch-with-retry.js: fetch, but try again when the problem is probably temporary.
//
//   fetchWithRetry(url, options, tries = 3) -> Promise<Response>
//
// tries is the total number of attempts. Before attempt 2 it waits 1 s, before attempt 3 it waits 2 s,
// before attempt 4 it waits 4 s, and so on (exponential backoff: the wait doubles each time).
//
// Tries again on:          network errors (no answer at all), 429 Too Many Requests, and 5xx server errors.
// Does NOT try again on:   other 4xx (400, 401, 403, 404, ...). Those mean the request itself is wrong,
//                          so sending the same request again gets the same answer.
// Gives up at once when:   options.signal is aborted (a timeout or a cancel), even in the middle of a wait.
// Per-attempt timeout:     pass { attemptTimeoutMs } as the 4th argument (see below).
//
// It returns the last Response, even a failed one, just like fetch: check res.ok yourself.
// It throws only when the last attempt got no answer at all, or the signal was aborted.
// Send a string or Buffer body: a stream body is used up by the first attempt and can't be sent again.

'use strict';

const BASE_DELAY_MS = 1000;

function shouldRetryStatus(status) {
  return status === 429 || status >= 500;
}

// Wait ms milliseconds, but stop early (with the signal's reason) if the signal is aborted.
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

// The 4th argument holds extras:
//   attemptTimeoutMs   give up on one attempt after this long, and treat it like a network error (retry).
//                      Unlike options.signal, which covers all attempts and the waits together.
//   baseDelayMs, fetchImpl   for tests: shorten the waits, swap out fetch.
async function fetchWithRetry(url, options = {}, tries = 3,
  { attemptTimeoutMs, baseDelayMs = BASE_DELAY_MS, fetchImpl = globalThis.fetch } = {}) {
  if (!Number.isInteger(tries) || tries < 1) throw new RangeError('tries must be a whole number, 1 or more');
  const signal = options.signal;

  for (let attempt = 1; ; attempt++) {
    const isLast = attempt === tries;
    let res;
    try {
      let attemptOptions = options;
      if (attemptTimeoutMs) {
        const timeout = AbortSignal.timeout(attemptTimeoutMs);
        attemptOptions = { ...options, signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
      }
      res = await fetchImpl(url, attemptOptions);
    } catch (err) {
      // The caller's own signal (a cancel or overall timeout) means "stop", not "try again".
      // A per-attempt timeout leaves that signal alone, so it is retried like a network error.
      if (isLast || (signal && signal.aborted)) throw err;
      await sleep(baseDelayMs * 2 ** (attempt - 1), signal);
      continue;
    }
    if (isLast || !shouldRetryStatus(res.status)) return res;
    await res.body?.cancel();                      // free the connection of a response we won't read
    await sleep(baseDelayMs * 2 ** (attempt - 1), signal);
  }
}

module.exports = { fetchWithRetry, shouldRetryStatus, BASE_DELAY_MS };
