'use strict';
// Infomaniak kDrive REST API. THE RULE: kDrive is the owner's main drive and K2G only reads it
// (list a folder, download a file). Every request is a GET. Never add one that writes.

const fs = require('node:fs');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { ApiError, CancelledError, RateLimiter, backoff, sleep, throwIfAborted } = require('./http');

const ROOT_ID = '1';
const IDLE_TIMEOUT_MS = 120000;

/** Accepts a bare number or a kDrive web address such as .../kdrive/app/drive/123456/files/5 */
function parseDriveId(input) {
  const text = String(input || '').trim();
  const match = /^(\d+)$/.exec(text) || /\/drive\/(\d+)/.exec(text);
  return match ? match[1] : '';
}

class KDrive {
  constructor({ token, driveId, baseUrl = 'https://api.infomaniak.com', limiter, retryBase = 1000 }) {
    this.token = String(token || '').trim();
    this.driveId = parseDriveId(driveId);
    if (!this.token) throw new Error('kDrive API token is missing');
    if (!this.driveId) throw new Error('kDrive ID is missing or not a number');
    this.baseUrl = baseUrl;
    this.retryBase = retryBase;
    // Infomaniak allows 60 requests per minute; stay a little under it.
    this.limiter = limiter || new RateLimiter(55, 60000);
  }

  async request(path, { signal, timeoutMs = 60000, stream = false } = {}) {
    for (let attempt = 0; ; attempt++) {
      await this.limiter.take(signal);
      // A download must not be cut off by a total time limit; it has an idle timeout instead.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response;
      try {
        response = await fetch(this.baseUrl + path, {
          method: 'GET', // the only method ever sent to kDrive
          headers: { Authorization: `Bearer ${this.token}` },
          signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        });
        if (response.ok) {
          if (stream) return response;
          return await response.json();
        }
      } catch (error) {
        throwIfAborted(signal);
        if (attempt >= 4) throw new Error(`Cannot reach kDrive: ${error.cause?.message || error.message}`);
        await sleep(backoff(attempt, null, this.retryBase), signal);
        continue;
      } finally {
        clearTimeout(timer);
      }

      const body = await response.json().catch(() => ({}));
      if ((response.status === 429 || response.status >= 500) && attempt < 5) {
        const wait = response.status === 429
          ? Math.max(backoff(attempt, response, this.retryBase), this.retryBase * 15)
          : backoff(attempt, response, this.retryBase);
        await sleep(wait, signal);
        continue;
      }
      let detail = body.error?.description || response.statusText;
      if (response.status === 401) detail = 'the API token is wrong or expired';
      if (response.status === 403) detail = 'the token needs the "drive" scope and access to this kDrive';
      throw new ApiError('kDrive', response.status, body.error?.code, detail);
    }
  }

  /** Returns every direct child of a folder. */
  async list(folderId, { signal } = {}) {
    const items = [];
    let cursor = '';
    do {
      const query = new URLSearchParams({ limit: '1000' });
      if (cursor) query.set('cursor', cursor);
      const page = await this.request(`/3/drive/${this.driveId}/files/${encodeURIComponent(folderId)}/files?${query}`, { signal });
      if (page.result !== 'success' || !Array.isArray(page.data)) {
        throw new ApiError('kDrive', 200, page.error?.code, page.error?.description || 'unexpected answer');
      }
      for (const item of page.data) {
        items.push({
          id: String(item.id),
          name: item.name,
          isFolder: item.type === 'dir',
          size: typeof item.size === 'number' ? item.size : null,
          mimeType: item.mime_type || '',
          modifiedAt: item.last_modified_at || null,
        });
      }
      cursor = page.has_more ? page.cursor : '';
    } while (cursor);
    return items;
  }

  /** Streams a file to disk. Returns its size and MD5 so the upload can be verified. */
  async download(file, destination, { signal, onBytes } = {}) {
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);
      const idle = new AbortController();
      let timer;
      const touch = () => {
        clearTimeout(timer);
        timer = setTimeout(() => idle.abort(), IDLE_TIMEOUT_MS);
      };
      try {
        const combined = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
        const response = await this.request(`/2/drive/${this.driveId}/files/${encodeURIComponent(file.id)}/download`, {
          signal: combined,
          stream: true,
        });
        const hash = crypto.createHash('md5');
        let size = 0;
        const meter = new Transform({
          transform(chunk, _encoding, done) {
            touch();
            hash.update(chunk);
            size += chunk.length;
            if (onBytes) onBytes(size);
            done(null, chunk);
          },
        });
        touch();
        const source = response.body ? Readable.fromWeb(response.body) : Readable.from([]);
        await pipeline(source, meter, fs.createWriteStream(destination), { signal: combined });
        if (file.size !== null && size !== file.size) {
          throw new Error(`download is incomplete (${size} of ${file.size} bytes)`);
        }
        return { size, md5: hash.digest('hex') };
      } catch (error) {
        throwIfAborted(signal);
        if (error instanceof ApiError || error instanceof CancelledError || attempt >= 2) throw error;
        await sleep(backoff(attempt, null, this.retryBase), signal);
      } finally {
        clearTimeout(timer);
      }
    }
  }
}

module.exports = { KDrive, ROOT_ID, parseDriveId };
