'use strict';

class ApiError extends Error {
  constructor(service, status, code, detail) {
    super(`${service} error ${status}${code ? ` (${code})` : ''}: ${detail || 'request failed'}`);
    this.name = 'ApiError';
    this.service = service;
    this.status = status;
    this.code = code || '';
  }
}

class CancelledError extends Error {
  constructor() {
    super('Cancelled');
    this.name = 'CancelledError';
  }
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw new CancelledError();
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Sliding window limiter: at most `max` calls in any `windowMs`. */
class RateLimiter {
  constructor(max, windowMs, onWait) {
    this.max = max;
    this.windowMs = windowMs;
    this.onWait = onWait;
    this.stamps = [];
  }

  async take(signal) {
    for (;;) {
      throwIfAborted(signal);
      const now = Date.now();
      while (this.stamps.length && now - this.stamps[0] >= this.windowMs) this.stamps.shift();
      if (this.stamps.length < this.max) {
        this.stamps.push(now);
        return;
      }
      const wait = this.windowMs - (now - this.stamps[0]) + 25;
      if (this.onWait && wait > 2000) this.onWait(wait);
      await sleep(wait, signal);
    }
  }
}

/** Exponential back-off with jitter; honours Retry-After when the server sends it. */
function backoff(attempt, response, base = 1000) {
  const header = response && response.headers.get('retry-after');
  const seconds = header ? Number(header) : NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 120000);
  return Math.min(base * 2 ** attempt, 60000) + Math.floor(Math.random() * base * 0.25);
}

/** Combines the user's cancel signal with a time limit for one request. */
function withTimeout(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

module.exports = { ApiError, CancelledError, RateLimiter, backoff, sleep, throwIfAborted, withTimeout };
