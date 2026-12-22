'use strict';
// Google Drive API v3. THE RULE: K2G only reads and adds. It never deletes, trashes,
// moves, renames or overwrites anything. Do not add a call that can.

const fs = require('node:fs/promises');
const { ApiError, backoff, sleep, throwIfAborted, withTimeout } = require('./http');
const { TOKEN_URL } = require('./oauth');

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const CHUNK = 8 * 1024 * 1024; // must be a multiple of 256 KiB
const FATAL_REASONS = new Set(['storageQuotaExceeded', 'teamDriveFileLimitExceeded', 'dailyLimitExceeded', 'uploadLimitExceeded']);
const RETRY_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

const escapeQuery = (value) => String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

class GDrive {
  constructor({ clientId, clientSecret, refreshToken, baseUrl = 'https://www.googleapis.com', tokenUrl = TOKEN_URL, retryBase = 1000, chunkSize = CHUNK }) {
    if (!clientId || !clientSecret || !refreshToken) throw new Error('Google Drive is not connected');
    Object.assign(this, { clientId, clientSecret, refreshToken, baseUrl, tokenUrl, retryBase, chunkSize });
    this.accessToken = '';
    this.expiresAt = 0;
  }

  async token(signal) {
    if (this.accessToken && Date.now() < this.expiresAt - 60000) return this.accessToken;
    const response = await fetch(this.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        refresh_token: this.refreshToken,
        grant_type: 'refresh_token',
      }),
      signal: withTimeout(signal, 60000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.access_token) {
      const detail = body.error === 'invalid_grant'
        ? 'the Google sign-in expired or was removed. Sign in again.'
        : body.error_description || body.error || response.statusText;
      throw new ApiError('Google', response.status === 200 ? 401 : response.status, body.error, detail);
    }
    this.accessToken = body.access_token;
    this.expiresAt = Date.now() + (body.expires_in || 3600) * 1000;
    return this.accessToken;
  }

  async toError(response) {
    const body = await response.json().catch(() => ({}));
    const reason = body.error?.errors?.[0]?.reason || body.error?.status || '';
    const error = new ApiError('Google Drive', response.status, reason, body.error?.message || response.statusText);
    error.fatal = FATAL_REASONS.has(reason) || response.status === 401;
    error.retryable = response.status === 429 || response.status >= 500 || RETRY_REASONS.has(reason);
    return error;
  }

  /** JSON call with retries. `retry: false` for calls that are not safe to repeat blindly. */
  async call(path, { method = 'GET', body, signal, retry = true } = {}) {
    // DELETE, PATCH and PUT are how Drive removes or changes things, so they are refused here.
    if (method !== 'GET' && method !== 'POST') throw new Error(`K2G only reads and adds: ${method} is not allowed`);
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);
      const token = await this.token(signal);
      let response;
      try {
        response = await fetch(this.baseUrl + path, {
          method,
          headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json; charset=UTF-8' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: withTimeout(signal, 60000),
        });
        if (response.ok) return await response.json();
      } catch (error) {
        throwIfAborted(signal);
        if (!retry || attempt >= 4) throw new Error(`Cannot reach Google Drive: ${error.cause?.message || error.message}`);
        await sleep(backoff(attempt, null, this.retryBase), signal);
        continue;
      }
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        this.accessToken = '';
        continue;
      }
      const error = await this.toError(response);
      // A rate-limit refusal means nothing was done, so it is always safe to repeat.
      const refused = response.status === 429 || RETRY_REASONS.has(error.code);
      if (error.retryable && (retry || refused) && attempt < 6) {
        await sleep(backoff(attempt, response, this.retryBase), signal);
        continue;
      }
      throw error;
    }
  }

  async query(q, { signal, orderBy } = {}) {
    const files = [];
    let pageToken = '';
    do {
      const params = new URLSearchParams({
        q,
        pageSize: '1000',
        fields: 'nextPageToken,files(id,name,mimeType,size)',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      });
      if (orderBy) params.set('orderBy', orderBy);
      if (pageToken) params.set('pageToken', pageToken);
      const page = await this.call(`/drive/v3/files?${params}`, { signal });
      for (const file of page.files || []) {
        files.push({
          id: file.id,
          name: file.name,
          isFolder: file.mimeType === FOLDER_MIME,
          size: file.size === undefined ? null : Number(file.size),
        });
      }
      pageToken = page.nextPageToken || '';
    } while (pageToken);
    return files;
  }

  list(folderId, { signal } = {}) {
    return this.query(`'${escapeQuery(folderId)}' in parents and trashed = false`, { signal, orderBy: 'createdTime' });
  }

  listFolders(folderId, { signal } = {}) {
    return this.query(`'${escapeQuery(folderId)}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`, { signal, orderBy: 'name' });
  }

  listSharedWithMe({ signal } = {}) {
    return this.query(`sharedWithMe = true and mimeType = '${FOLDER_MIME}' and trashed = false`, { signal });
  }

  async listSharedDrives({ signal } = {}) {
    const drives = [];
    let pageToken = '';
    do {
      const params = new URLSearchParams({ pageSize: '100' });
      if (pageToken) params.set('pageToken', pageToken);
      const page = await this.call(`/drive/v3/drives?${params}`, { signal });
      for (const drive of page.drives || []) drives.push({ id: drive.id, name: drive.name, isFolder: true });
      pageToken = page.nextPageToken || '';
    } while (pageToken);
    return drives;
  }

  async account({ signal } = {}) {
    const about = await this.call('/drive/v3/about?fields=user(emailAddress,displayName)', { signal });
    return about.user?.emailAddress || about.user?.displayName || 'connected';
  }

  async createFolder(parentId, name, { signal } = {}) {
    const create = () => this.call('/drive/v3/files?supportsAllDrives=true&fields=id', {
      method: 'POST',
      body: { name, mimeType: FOLDER_MIME, parents: [parentId] },
      signal,
      retry: false,
    });
    try {
      return (await create()).id;
    } catch (error) {
      throwIfAborted(signal);
      if (error.fatal || (error instanceof ApiError && !error.retryable)) throw error;
      // The answer was lost: the folder may exist already, so look before creating again.
      await sleep(this.retryBase * 2, signal);
      const existing = (await this.listFolders(parentId, { signal })).find((folder) => folder.name === name);
      return existing ? existing.id : (await create()).id;
    }
  }

  /** Resumable upload of a local file, or of `data` held in memory. Resumes from the last byte Google confirmed. */
  async upload({ parentId, name, path, data, size = data?.length, mimeType, modifiedAt }, { signal, onBytes } = {}) {
    const metadata = { name, parents: [parentId] };
    if (modifiedAt) metadata.modifiedTime = new Date(modifiedAt * 1000).toISOString();
    const fields = 'supportsAllDrives=true&fields=id,size,md5Checksum';

    // An empty file has nothing to upload: creating the entry is enough.
    if (size === 0) return this.call(`/drive/v3/files?${fields}`, { method: 'POST', body: metadata, signal, retry: false });

    const handle = data ? null : await fs.open(path, 'r');
    try {
      const session = await this.startSession(fields, metadata, size, mimeType, signal);
      const buffer = data ? null : Buffer.allocUnsafe(Math.min(this.chunkSize, size));
      let offset = 0;
      let failures = 0;
      let askStatus = false;
      for (;;) {
        throwIfAborted(signal);
        let response;
        try {
          if (askStatus) {
            response = await this.put(session, { 'Content-Range': `bytes */${size}` }, undefined, signal);
          } else {
            const length = Math.min(this.chunkSize, size - offset);
            let chunk = data?.subarray(offset, offset + length);
            if (!data) {
              const { bytesRead } = await handle.read(buffer, 0, length, offset);
              if (bytesRead !== length) throw new ApiError('Google Drive', 0, 'localRead', 'temporary file changed during upload');
              chunk = buffer.subarray(0, length);
            }
            response = await this.put(session, { 'Content-Range': `bytes ${offset}-${offset + length - 1}/${size}` }, chunk, signal);
          }
        } catch (error) {
          throwIfAborted(signal);
          if (error.code === 'localRead' || ++failures > 5) throw error;
          await sleep(backoff(failures, null, this.retryBase), signal);
          askStatus = true;
          continue;
        }

        if (response.status === 200 || response.status === 201) {
          if (onBytes) onBytes(size);
          return await response.json();
        }
        if (response.status === 308) {
          const match = /bytes=0-(\d+)/.exec(response.headers.get('range') || '');
          const next = match ? Number(match[1]) + 1 : 0;
          await response.arrayBuffer().catch(() => {});
          if (next > offset) failures = 0;
          else if (++failures > 5) throw new ApiError('Google Drive', 308, 'stalled', 'upload is not making progress');
          offset = next;
          askStatus = false;
          if (onBytes) onBytes(offset);
          continue;
        }
        const error = await this.toError(response);
        if (!error.retryable || ++failures > 5) throw error;
        await sleep(backoff(failures, response, this.retryBase), signal);
        askStatus = true;
      }
    } finally {
      await handle?.close();
    }
  }

  async startSession(fields, metadata, size, mimeType, signal) {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.token(signal);
      const headers = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(size),
      };
      // Never ask Google to convert: a Google-native type would change the file.
      if (mimeType && !mimeType.startsWith('application/vnd.google-apps')) headers['X-Upload-Content-Type'] = mimeType;
      let response;
      try {
        response = await fetch(`${this.baseUrl}/upload/drive/v3/files?uploadType=resumable&${fields}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(metadata),
          signal: withTimeout(signal, 60000),
        });
      } catch (error) {
        throwIfAborted(signal);
        if (attempt >= 4) throw new Error(`Cannot reach Google Drive: ${error.cause?.message || error.message}`);
        await sleep(backoff(attempt, null, this.retryBase), signal);
        continue;
      }
      const location = response.headers.get('location');
      if (response.ok && location) return location;
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        this.accessToken = '';
        continue;
      }
      const error = await this.toError(response);
      if (!error.retryable || attempt >= 6) throw error;
      await sleep(backoff(attempt, response, this.retryBase), signal);
    }
  }

  put(url, headers, body, signal) {
    // 308 means "send more" here, not a redirect, so redirects are handled by hand.
    return fetch(url, { method: 'PUT', headers, body, redirect: 'manual', signal: withTimeout(signal, 600000) });
  }
}

module.exports = { GDrive, FOLDER_MIME };
