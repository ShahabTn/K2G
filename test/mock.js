'use strict';
// Local stand-in for the kDrive, OneDrive (Microsoft Graph) and Google Drive endpoints K2G uses.

const http = require('node:http');
const crypto = require('node:crypto');

const FOLDER = 'application/vnd.google-apps.folder';
const md5 = (buffer) => crypto.createHash('md5').update(buffer).digest('hex');

async function startMock({ pageSize = 2 } = {}) {
  const k = new Map([['1', { id: '1', name: 'root', dir: true, parent: null }]]);
  const g = new Map([['root', { id: 'root', name: 'My Drive', mimeType: FOLDER, parents: [] }]]);
  // OneDrive: ids are "driveId|itemId"; 'root' is the signed-in person's drive root.
  const o = new Map([['root', { id: 'root', name: 'root', dir: true, parent: null, drive: 'me' }]]);
  const sessions = new Map();
  const faults = []; // { match: (method, url) => bool, times, run: (req, res) }
  const log = [];
  let next = 100;

  const api = {
    k, g, o, faults, log,
    msRefresh: 0,
    addO(parent, name, content, extra = {}) {
      const id = `o${next++}`;
      o.set(id, { id, name, parent: String(parent), dir: content === undefined, content: content === undefined ? null : Buffer.from(content), drive: extra.drive || 'me', ...extra });
      return id;
    },
    addK(parent, name, content) {
      const id = String(next++);
      k.set(id, { id, name, parent: String(parent), dir: content === undefined, content: content === undefined ? null : Buffer.from(content) });
      return id;
    },
    addG(parent, name, content) {
      const id = `g${next++}`;
      g.set(id, { id, name, parents: [parent], mimeType: content === undefined ? FOLDER : 'text/plain', content: content === undefined ? null : Buffer.from(content), created: next });
      return id;
    },
    /** Flat { path: content } picture of everything under a Google folder. */
    tree(id, prefix = '', out = {}) {
      for (const file of g.values()) {
        if (file.trashed || file.parents[0] !== id) continue;
        if (file.mimeType === FOLDER) {
          out[`${prefix}${file.name}/`] = null;
          api.tree(file.id, `${prefix}${file.name}/`, out);
        } else out[`${prefix}${file.name}`] = file.content.toString('latin1');
      }
      return out;
    },
    fail(match, run, times = 1) {
      faults.push({ match, run, times });
    },
  };

  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const view = (file) => ({ id: file.id, name: file.name, mimeType: file.mimeType, ...(file.content ? { size: String(file.content.length), md5Checksum: md5(file.content) } : {}) });
  const create = (metadata, content) => {
    const id = `g${next++}`;
    const file = { id, name: metadata.name, parents: metadata.parents, mimeType: metadata.mimeType || 'application/octet-stream', modifiedTime: metadata.modifiedTime, content, created: next };
    if (file.mimeType === FOLDER) file.content = null;
    else file.content = content || Buffer.alloc(0);
    g.set(id, file);
    return file;
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://mock');
      log.push(`${req.method} ${url.pathname}`);
      const fault = faults.find((f) => f.times > 0 && f.match(req.method, url, req));
      if (fault) {
        fault.times--;
        fault.run(req, res, body);
        return;
      }
      let m;
      if (url.pathname === '/token') return json(res, 200, { access_token: 'access', expires_in: 3600, refresh_token: 'refresh', scope: 'https://www.googleapis.com/auth/drive' });

      // ----- Microsoft sign-in and OneDrive -----
      if (url.pathname === '/ms/token') {
        const form = new URLSearchParams(body.toString());
        if (form.get('client_secret')) return json(res, 400, { error: 'invalid_request', error_description: 'public clients have no secret' });
        api.msRefresh++;
        return json(res, 200, { access_token: 'msaccess', expires_in: 3600, refresh_token: `msrefresh${api.msRefresh}`, scope: 'Files.Read.All User.Read' });
      }
      if ((m = /^\/dl\/(o\d+)$/.exec(url.pathname))) {
        const content = o.get(m[1]).content;
        res.writeHead(200, { 'Content-Length': content.length });
        return res.end(content);
      }
      if (url.pathname.startsWith('/graph/')) {
        if (req.headers.authorization !== 'Bearer msaccess') return json(res, 401, { error: { code: 'InvalidAuthenticationToken' } });
        if (req.method !== 'GET') return json(res, 403, { error: { code: 'accessDenied', message: 'read only' } });
        const graph = url.pathname.slice('/graph'.length);
        const item = (entry) => {
          const base = { id: entry.id, name: entry.name, parentReference: { driveId: entry.drive }, lastModifiedDateTime: '2026-01-02T03:04:05Z' };
          if (entry.remote) {
            const target = o.get(entry.remote);
            return { ...base, remoteItem: { id: target.id, parentReference: { driveId: target.drive }, ...(target.dir ? { folder: {} } : { file: {}, size: target.content.length }) } };
          }
          if (entry.package) return { ...base, package: { type: entry.package }, size: 10 };
          return entry.dir ? { ...base, folder: { childCount: 0 } } : { ...base, size: entry.content.length, file: { mimeType: 'text/plain' } };
        };
        if (graph === '/me') return json(res, 200, { displayName: 'Me', userPrincipalName: 'me@outlook.com' });
        const children = /^\/(?:me\/drive\/root|drives\/[^/]+\/items\/([^/]+))\/children$/.exec(graph);
        if (children) {
          const parent = children[1] ? decodeURIComponent(children[1]) : 'root';
          const all = [...o.values()].filter((entry) => entry.parent === parent);
          const start = Number(url.searchParams.get('skip') || 0);
          const more = start + pageSize < all.length;
          return json(res, 200, { value: all.slice(start, start + pageSize).map(item), ...(more ? { '@odata.nextLink': `${api.url}${url.pathname}?skip=${start + pageSize}` } : {}) });
        }
        const one = /^\/drives\/[^/]+\/items\/([^/]+)$/.exec(graph);
        if (one) {
          const id = decodeURIComponent(one[1]);
          return json(res, 200, { id, size: o.get(id).content.length, '@microsoft.graph.downloadUrl': `${api.url}/dl/${id}` });
        }
      }

      // ----- kDrive -----
      if (/^\/[23]\/drive\//.test(url.pathname) && req.headers.authorization !== 'Bearer ktoken') return json(res, 401, { result: 'error', error: { code: 'not_authorized' } });
      if ((m = /^\/3\/drive\/(\d+)\/files\/(\d+)\/files$/.exec(url.pathname))) {
        const all = [...k.values()].filter((item) => item.parent === m[2]);
        const start = Number(url.searchParams.get('cursor') || 0);
        const data = all.slice(start, start + pageSize).map((item) => ({ id: Number(item.id), name: item.name, type: item.dir ? 'dir' : 'file', size: item.dir ? undefined : item.content.length, mime_type: 'text/plain', last_modified_at: 1700000000 }));
        return json(res, 200, { result: 'success', data, has_more: start + pageSize < all.length, cursor: String(start + pageSize) });
      }
      if ((m = /^\/2\/drive\/(\d+)\/files\/(\d+)\/download$/.exec(url.pathname))) {
        const content = k.get(m[2]).content;
        res.writeHead(200, { 'Content-Length': content.length });
        return res.end(content);
      }

      // ----- Google Drive -----
      if (url.pathname === '/drive/v3/about') return json(res, 200, { user: { emailAddress: 'me@example.com' } });
      if (url.pathname === '/drive/v3/drives') return json(res, 200, { drives: [{ id: 'team1', name: 'Team drive' }] });
      if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
        const q = url.searchParams.get('q');
        const parent = /^'((?:\\.|[^'\\])*)' in parents/.exec(q)?.[1];
        const onlyFolders = q.includes(`mimeType = '${FOLDER}'`);
        const all = [...g.values()].filter((file) => !file.trashed && (parent ? file.parents[0] === parent : false) && (!onlyFolders || file.mimeType === FOLDER)).sort((a, b) => a.created - b.created);
        const start = Number(url.searchParams.get('pageToken') || 0);
        return json(res, 200, { files: all.slice(start, start + pageSize).map(view), ...(start + pageSize < all.length ? { nextPageToken: String(start + pageSize) } : {}) });
      }
      if (url.pathname === '/drive/v3/files' && req.method === 'POST') return json(res, 200, view(create(JSON.parse(body), null)));
      if (url.pathname === '/upload/drive/v3/files' && req.method === 'POST') {
        const id = String(next++);
        sessions.set(id, { metadata: JSON.parse(body), size: Number(req.headers['x-upload-content-length']), data: Buffer.alloc(0) });
        res.writeHead(200, { Location: `http://127.0.0.1:${server.address().port}/session/${id}` });
        return res.end();
      }
      if ((m = /^\/session\/(\d+)$/.exec(url.pathname))) {
        const session = sessions.get(m[1]);
        const range = /bytes (\d+)-(\d+)\/(\d+)/.exec(req.headers['content-range']);
        if (range) {
          if (Number(range[1]) !== session.data.length) return json(res, 400, { error: { message: 'wrong offset' } });
          session.data = Buffer.concat([session.data, body]);
        }
        if (session.data.length === session.size) {
          session.file ||= create(session.metadata, session.data);
          return json(res, 200, view(session.file));
        }
        res.writeHead(308, session.data.length ? { Range: `bytes=0-${session.data.length - 1}` } : {});
        return res.end();
      }
      json(res, 404, { error: { message: `no route ${url.pathname}` } });
    });
  });

  api.sessions = sessions;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  api.url = `http://127.0.0.1:${server.address().port}`;
  api.close = () => { server.close(); server.closeAllConnections(); };
  return api;
}

module.exports = { startMock, FOLDER };
