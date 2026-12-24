'use strict';
// Microsoft OneDrive (personal) through Microsoft Graph. THE RULE: OneDrive is only read
// (list a folder, download a file). Every request is a GET, and the sign-in itself only
// grants read access (Files.Read.All), so Microsoft would refuse any change anyway.

const fs = require('node:fs');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { ApiError, CancelledError, backoff, sleep, throwIfAborted, withTimeout } = require('./http');
const { MS_SCOPE, MS_TOKEN_URL } = require('./oauth');

const ROOT_ID = 'root';
const IDLE_TIMEOUT_MS = 120000;
const SELECT = 'id,name,size,file,folder,package,remoteItem,parentReference,lastModifiedDateTime';

// An item id is "driveId|itemId", because a folder someone shared with you lives in their drive.
const itemPath = (id) => {
  if (id === ROOT_ID) return '/me/drive/root';
  const [drive, item] = String(id).split('|');
  if (!drive) return `/me/drive/items/${encodeURIComponent(item)}`;
  return `/drives/${encodeURIComponent(drive)}/items/${encodeURIComponent(item)}`;
};

class OneDrive {
  constructor({ clientId, refreshToken, onRefreshToken, baseUrl = 'https://graph.microsoft.com/v1.0', tokenUrl = MS_TOKEN_URL, retryBase = 1000 }) {
    if (!clientId || !refreshToken) throw new Error('OneDrive is not connected');
    Object.assign(this, { clientId, refreshToken, onRefreshToken, baseUrl, tokenUrl, retryBase });
    this.accessToken = '';
    this.expiresAt = 0;
  }

  async token(signal) {
    if (this.accessToken && Date.now() < this.expiresAt - 60000) return this.accessToken;
    const response = await fetch(this.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.clientId, refresh_token: this.refreshToken, grant_type: 'refresh_token', scope: MS_SCOPE }),
      signal: withTimeout(signal, 60000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.access_token) {
      const detail = body.error === 'invalid_grant'
        ? 'the Microsoft sign-in expired or was removed. Sign in to OneDrive again.'
        : body.error_description || body.error || response.statusText;
      throw new ApiError('Microsoft', response.status === 200 ? 401 : response.status, body.error, detail);
    }
    this.accessToken = body.access_token;
    this.expiresAt = Date.now() + (body.expires_in || 3600) * 1000;
    // Microsoft hands out a new refresh token each time; keeping the newest keeps the sign-in alive.
    if (body.refresh_token && body.refresh_token !== this.refreshToken) {
      this.refreshToken = body.refresh_token;
      this.onRefreshToken?.(body.refresh_token);
    }
    return this.accessToken;
  }

  /** GET with retries. `url` is a Graph path or a full next-page address. */
  async request(url, { signal, stream = false, timeoutMs = 60000 } = {}) {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);
      const token = await this.token(signal);
      let response;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        response = await fetch(url.startsWith('http') ? url : this.baseUrl + url, {
          method: 'GET', // the only method ever sent to OneDrive
          headers: { Authorization: `Bearer ${token}` },
          signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        });
        if (response.ok) return stream ? response : await response.json();
      } catch (error) {
        throwIfAborted(signal);
        if (attempt >= 4) throw new Error(`Cannot reach OneDrive: ${error.cause?.message || error.message}`);
        await sleep(backoff(attempt, null, this.retryBase), signal);
        continue;
      } finally {
        clearTimeout(timer);
      }
      const body = await response.json().catch(() => ({}));
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        this.accessToken = '';
        continue;
      }
      if ((response.status === 429 || response.status >= 500) && attempt < 5) {
        await sleep(backoff(attempt, response, this.retryBase), signal);
        continue;
      }
      const error = new ApiError('OneDrive', response.status, body.error?.code, body.error?.message || response.statusText);
      error.fatal = response.status === 401;
      throw error;
    }
  }

  async account({ signal } = {}) {
    const me = await this.request('/me?$select=displayName,userPrincipalName,mail', { signal });
    return me.mail || me.userPrincipalName || me.displayName || 'OneDrive';
  }

  /** Returns every direct child of a folder, in the same shape as kDrive's list. */
  async list(folderId, { signal } = {}) {
    const items = [];
    let next = `${itemPath(folderId)}/children?$top=1000&$select=${SELECT}`;
    while (next) {
      const page = await this.request(next, { signal });
      for (const item of page.value || []) {
        // A folder someone shared and you added: it lives in their drive.
        const remote = item.remoteItem;
        const target = remote || item;
        const drive = remote?.parentReference?.driveId;
        const isFolder = Boolean(target.folder);
        items.push({
          id: remote && drive ? `${drive}|${remote.id}` : `${item.parentReference?.driveId || ''}|${item.id}`,
          name: item.name,
          isFolder,
          size: isFolder ? null : typeof target.size === 'number' ? target.size : null,
          mimeType: target.file?.mimeType || '',
          modifiedAt: item.lastModifiedDateTime ? Math.floor(Date.parse(item.lastModifiedDateTime) / 1000) : null,
          // OneNote notebooks and the like have no file to download.
          ...(item.package && !isFolder ? { unsupported: `OneDrive keeps this as a ${item.package.type === 'oneNote' ? 'OneNote notebook' : 'package'}, which cannot be downloaded as a file` } : {}),
        });
      }
      next = page['@odata.nextLink'] || '';
    }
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
        // Graph answers with a short-lived download address that needs no token.
        const meta = await this.request(`${itemPath(file.id)}?$select=id,size,@microsoft.graph.downloadUrl`, { signal });
        const url = meta['@microsoft.graph.downloadUrl'];
        if (!url) throw new ApiError('OneDrive', 0, 'noDownload', 'this item cannot be downloaded');
        touch();
        const response = await fetch(url, { method: 'GET', signal: combined });
        if (!response.ok) throw new Error(`download failed (${response.status})`);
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
        const source = response.body ? Readable.fromWeb(response.body) : Readable.from([]);
        await pipeline(source, meter, fs.createWriteStream(destination), { signal: combined });
        if (file.size !== null && size !== file.size) throw new Error(`download is incomplete (${size} of ${file.size} bytes)`);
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

module.exports = { OneDrive, ROOT_ID };
