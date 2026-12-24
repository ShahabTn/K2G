'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { startMock } = require('./mock');
const { createRunLog } = require('../src/core/runlog');
const { KDrive, parseDriveId } = require('../src/core/kdrive');
const { GDrive } = require('../src/core/gdrive');
const { RateLimiter } = require('../src/core/http');
const { syncFolders } = require('../src/core/sync');
const { signIn } = require('../src/core/oauth');
const { OneDrive } = require('../src/core/onedrive');

const CHUNK = 256 * 1024;

async function setup(t) {
  const mock = await startMock();
  t.after(() => mock.close());
  const kdrive = new KDrive({ token: 'ktoken', driveId: '42', baseUrl: mock.url, limiter: new RateLimiter(10000, 1000), retryBase: 5 });
  const gdrive = new GDrive({ clientId: 'c', clientSecret: 's', refreshToken: 'r', baseUrl: mock.url, tokenUrl: `${mock.url}/token`, retryBase: 5, chunkSize: CHUNK });
  const source = mock.addK('1', 'Folder A');
  const target = mock.addG('root', 'Folder B');
  const events = [];
  const run = (extra) => syncFolders({ kdrive, gdrive, sourceId: source, targetId: target, onEvent: (e) => events.push(e), ...extra });
  return { mock, kdrive, gdrive, source, target, events, run };
}

const BIG = 'x'.repeat(CHUNK * 3 + 1234);

test('copies the tree with exact names, then skips everything on the next run', async (t) => {
  const { mock, source, target, run } = await setup(t);
  mock.addK(source, "  Ali's \\ report (final) .pdf", 'one');
  mock.addK(source, 'فاکتور ۱۴۰۵.txt', 'two');
  mock.addK(source, 'empty.txt', '');
  mock.addK(source, 'big.bin', BIG);
  const sub = mock.addK(source, "Müller & Co's files");
  mock.addK(sub, 'a.txt', 'a');
  mock.addK(mock.addK(sub, 'deeper'), 'b.txt', 'b');
  mock.addK(source, 'empty folder');

  const first = await run();
  assert.equal(first.status, 'done', first.message);
  assert.deepEqual([first.stats.copied, first.stats.skipped, first.stats.failed, first.stats.folders], [6, 0, 0, 3]);
  const expected = {
    "  Ali's \\ report (final) .pdf": 'one',
    [Buffer.from('فاکتور ۱۴۰۵.txt').toString()]: Buffer.from('two').toString(),
    'empty.txt': '',
    'big.bin': BIG,
    "Müller & Co's files/": null,
    "Müller & Co's files/a.txt": 'a',
    "Müller & Co's files/deeper/": null,
    "Müller & Co's files/deeper/b.txt": 'b',
    'empty folder/': null,
  };
  assert.deepEqual(mock.tree(target), expected);
  assertOnlyReadAndAdd(mock);

  const count = mock.g.size;
  const second = await run();
  assert.deepEqual([second.status, second.stats.copied, second.stats.skipped, second.stats.folders], ['done', 0, 6, 0]);
  assert.equal(mock.g.size, count);
});

test('leaves existing files alone, even when they differ, and adds only what is new', async (t) => {
  const { mock, source, target, run } = await setup(t);
  mock.addK(source, 'keep.txt', 'new version from kDrive');
  mock.addK(source, 'fresh.txt', 'fresh');
  mock.addK(source, 'Résumé.txt'.normalize('NFD'), 'same');
  const kept = mock.addG(target, 'keep.txt', 'old');
  mock.addG(target, 'Résumé.txt'.normalize('NFC'), 'same');
  mock.addG(target, 'only in google.txt', 'mine');

  const result = await run();
  assert.deepEqual([result.stats.copied, result.stats.skipped, result.stats.differing], [1, 2, 1]);
  assert.equal(mock.g.get(kept).content.toString(), 'old');
  assert.equal(mock.tree(target)['only in google.txt'], 'mine');
});

test('check mode reports but creates nothing', async (t) => {
  const { mock, source, run, events } = await setup(t);
  mock.addK(mock.addK(source, 'sub'), 'a.txt', 'abc');
  const count = mock.g.size;
  const result = await run({ preview: true, wrapName: 'Folder A' });
  assert.deepEqual([result.status, result.stats.copied, result.stats.bytes, result.stats.folders], ['done', 1, 3, 2]);
  assert.equal(mock.g.size, count);
  assert.ok(events.some((e) => e.type === 'planned' && e.path === 'sub/a.txt'));
});

test('can create the source folder itself inside the target, once', async (t) => {
  const { mock, source, target, run } = await setup(t);
  mock.addK(source, 'a.txt', 'a');
  await run({ wrapName: 'Folder A' });
  await run({ wrapName: 'Folder A' });
  assert.deepEqual(mock.tree(target), { 'Folder A/': null, 'Folder A/a.txt': 'a' });
});

test('resumes an upload after a server error and a partly accepted chunk', async (t) => {
  const { mock, source, target, run } = await setup(t);
  mock.addK(source, 'big.bin', BIG);
  const chunk = (method, url) => method === 'PUT' && url.pathname.startsWith('/session/');
  mock.fail(chunk, (req, res) => { res.writeHead(503).end(); });
  mock.fail(chunk, (req, res, body) => { // status query: nothing yet
    res.writeHead(308).end();
  });
  mock.fail(chunk, (req, res, body) => { // keeps only half of the chunk
    const session = mock.sessions.get(req.url.split('/').pop());
    session.data = Buffer.concat([session.data, body.subarray(0, CHUNK / 2)]);
    res.writeHead(308, { Range: `bytes=0-${session.data.length - 1}` }).end();
  });
  const result = await run();
  assert.equal(result.stats.copied, 1, result.message);
  assert.equal(mock.tree(target)['big.bin'], BIG);
});

test('retries rate limits and broken downloads', async (t) => {
  const { mock, source, target, run } = await setup(t);
  mock.addK(source, 'a.txt', 'abcdef');
  mock.fail((m, u) => u.pathname.endsWith('/files') && u.pathname.startsWith('/3/'), (req, res) => { res.writeHead(429).end('{}'); });
  mock.fail((m, u) => u.pathname.endsWith('/download'), (req, res) => {
    res.writeHead(200, { 'Content-Length': 6 });
    res.write('abc');
    setTimeout(() => res.destroy(), 10);
  });
  const result = await run();
  assert.equal(result.stats.copied, 1, result.message);
  assert.equal(mock.tree(target)['a.txt'], 'abcdef');
});

test('one bad file does not stop the others and is retried next time', async (t) => {
  const { mock, source, target, run } = await setup(t);
  const bad = mock.addK(source, 'bad.txt', 'bad');
  mock.addK(source, 'good.txt', 'good');
  mock.fail((m, u) => u.pathname.endsWith(`/${bad}/download`), (req, res) => { res.writeHead(404, { 'Content-Type': 'application/json' }).end('{}'); });
  const first = await run();
  assert.deepEqual([first.stats.copied, first.stats.failed], [1, 1]);
  const second = await run();
  assert.deepEqual([second.stats.copied, second.stats.skipped, second.stats.failed], [1, 1, 0]);
});

// The rule: nothing on either drive is ever removed or changed, whatever goes wrong.
function assertOnlyReadAndAdd(mock) {
  assert.ok(mock.log.length > 0);
  for (const request of mock.log) assert.match(request, /^(GET |POST |PUT \/session\/)/);
  assert.ok(mock.log.filter((r) => / \/[23]\/drive\//.test(r)).every((r) => r.startsWith('GET ')), 'kDrive is only read');
  assert.ok([...mock.g.values()].every((file) => !file.trashed));
}

test('a damaged upload is kept and reported, never removed', async (t) => {
  const { mock, source, target, events, run } = await setup(t);
  mock.addK(source, 'a.txt', 'abc');
  const broken = mock.addG('root', 'scratch', 'zzz');
  mock.fail((m, u) => u.pathname.startsWith('/session/'), (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: broken, md5Checksum: '0'.repeat(32) }));
  });
  const result = await run();
  assert.deepEqual([result.stats.copied, result.stats.damaged, result.stats.failed], [0, 1, 0]);
  assert.match(events.find((e) => e.type === 'damaged').attention, /remove that copy yourself/);
  assertOnlyReadAndAdd(mock);
});

test('a file that does not match is left on both sides and reported with its sizes', async (t) => {
  const { mock, source, target, events, run } = await setup(t);
  mock.addK(source, 'a.txt', 'new and longer');
  mock.addG(target, 'a.txt', 'old');
  mock.addG(target, 'only in google.txt', 'keep me');
  for (const preview of [true, false]) {
    events.length = 0;
    const result = await run({ preview });
    assert.deepEqual([result.stats.copied, result.stats.differing], [0, 1]);
    assert.equal(events.find((e) => e.type === 'skipped').attention, 'Different size: kDrive 14 bytes, Google Drive 3 bytes. Both are left as they are.');
  }
  assert.deepEqual(mock.tree(target), { 'a.txt': 'old', 'only in google.txt': 'keep me' });
  assertOnlyReadAndAdd(mock);
});

test('the Google client refuses any request that could remove or change something', async (t) => {
  const { mock, gdrive } = await setup(t);
  for (const method of ['DELETE', 'PATCH', 'PUT']) {
    await assert.rejects(gdrive.call('/drive/v3/files/x', { method }), /only reads and adds/);
  }
  assert.equal(mock.log.length, 0);
  assert.equal(gdrive.trash, undefined);
});

test('a full Google Drive stops the run with a clear message', async (t) => {
  const { mock, source, run } = await setup(t);
  mock.addK(source, 'a.txt', 'a');
  mock.addK(source, 'b.txt', 'b');
  mock.fail((m, u) => u.pathname === '/upload/drive/v3/files', (req, res) => {
    res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'The user has exceeded their Drive storage quota', errors: [{ reason: 'storageQuotaExceeded' }] } }));
  }, 5);
  const result = await run();
  assert.equal(result.status, 'error');
  assert.match(result.message, /quota/);
});

test('cancel stops the run and leaves no temporary folder', async (t) => {
  const { mock, source, run } = await setup(t);
  mock.addK(source, 'a.txt', 'a');
  mock.addK(source, 'b.txt', 'b');
  const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('k2g-')).length;
  const controller = new AbortController();
  const result = await run({ signal: controller.signal, onEvent: (e) => { if (e.type === 'copied') controller.abort(); } });
  assert.deepEqual([result.status, result.stats.copied], ['cancelled', 1]);
  assert.equal(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('k2g-')).length, before);
});

test('wrong kDrive token gives a readable error', async (t) => {
  const { mock } = await setup(t);
  const bad = new KDrive({ token: 'nope', driveId: '42', baseUrl: mock.url });
  await assert.rejects(bad.list('1'), /token is wrong or expired/);
});

test('text held in memory is uploaded in pieces and arrives intact', async (t) => {
  const { mock, target } = await setup(t);
  const { GDrive } = require('../src/core/gdrive');
  const gdrive = new GDrive({ clientId: 'c', clientSecret: 's', refreshToken: 'r', baseUrl: mock.url, tokenUrl: `${mock.url}/token`, chunkSize: 4 });
  await gdrive.upload({ parentId: target, name: 'log.txt', data: Buffer.from('one two three'), mimeType: 'text/plain' });
  assert.equal(mock.tree(target)['log.txt'], 'one two three');
});

test('the run log names the run and lists what happened', () => {
  const job = { source: { path: 'kDrive / A' }, target: { path: 'My Drive / B' } };
  const log = createRunLog({ version: '1.0.0', preview: false, job, now: new Date(2026, 0, 2, 3, 4, 5) });
  log.add({ type: 'scan', path: '/' });
  log.add({ type: 'copied', path: 'x.txt' });
  log.add({ type: 'failed', path: 'y.txt', message: 'no' });
  log.add({ type: 'skipped', path: 'z.txt', attention: 'Different size.' });
  const text = log.text({ status: 'done', stats: { filesFound: 3, copied: 1, skipped: 1, failed: 1, folders: 0, differing: 1, damaged: 0 } });
  assert.match(text, /NEEDS YOUR ATTENTION \(1\)\nz\.txt: Different size\./);
  assert.equal(log.name, 'K2G 2026-01-02 03-04-05 kDrive copy.txt');
  assert.match(text, /COPIED {3}x\.txt\nFAILED {3}y\.txt: no\n/);
  assert.doesNotMatch(text, /SCAN/);
});

test('the overall percentage counts every missing file and ends at 100', async (t) => {
  const { mock, source, target, run } = await setup(t);
  const sub = mock.addK(source, 'sub');
  mock.addK(source, 'a.txt', 'aaaa');
  mock.addK(sub, 'b.txt', 'bb');
  mock.addK(sub, 'c.txt', 'cc');
  mock.addG(target, 'a.txt', 'aaaa');
  const seen = [];
  await run({ onEvent: (e) => { if (e.overall) seen.push(e.overall); } });
  assert.deepEqual([seen[0].percent, seen[0].files, seen[0].totalFiles, seen[0].totalBytes], [0, 0, 2, 4]);
  const percents = seen.map((o) => o.percent);
  assert.deepEqual(percents, [...percents].sort((a, b) => a - b));
  assert.deepEqual([percents.at(-1), seen.at(-1).files, seen.at(-1).bytes], [100, 2, 4]);

  // Nothing left to do is 100 % straight away.
  const again = [];
  await run({ onEvent: (e) => { if (e.overall) again.push(e.overall); } });
  assert.deepEqual([again.length, again[0].percent, again[0].totalFiles], [1, 100, 0]);
});

test('a folder that cannot be created is one failure and the run carries on', async (t) => {
  const { mock, source, target, run } = await setup(t);
  const sub = mock.addK(source, 'sub');
  mock.addK(mock.addK(sub, 'deeper'), 'x.txt', 'x');
  mock.addK(source, 'ok.txt', 'ok');
  mock.fail((m, u) => m === 'POST' && u.pathname === '/drive/v3/files', (req, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'no' } }));
  });
  let last;
  const result = await run({ onEvent: (e) => { if (e.overall) last = e.overall; } });
  assert.deepEqual([result.status, result.stats.copied, result.stats.failed], ['done', 1, 1]);
  assert.deepEqual(Object.keys(mock.tree(target)), ['ok.txt']);
  assert.equal(last.files, 1);
});

test('rate limiter spaces calls out', async () => {
  const limiter = new RateLimiter(3, 200);
  const started = Date.now();
  for (let i = 0; i < 7; i++) await limiter.take();
  assert.ok(Date.now() - started >= 390);
});

test('drive ID can be a number or a web address', () => {
  assert.equal(parseDriveId('123456'), '123456');
  assert.equal(parseDriveId('https://ksuite.infomaniak.com/34567/kdrive/app/drive/123456/files/5'), '123456');
  assert.equal(parseDriveId('my drive'), '');
});

test('Google sign-in returns the refresh token and ignores stray requests', async (t) => {
  const { mock } = await setup(t);
  const token = await signIn({
    clientId: 'c', clientSecret: 's', tokenUrl: `${mock.url}/token`,
    openBrowser: async (address) => {
      const url = new URL(address);
      const redirect = url.searchParams.get('redirect_uri');
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      assert.equal((await fetch(`${redirect}/?code=evil&state=wrong`)).status, 404);
      await fetch(`${redirect}/?code=abc&state=${url.searchParams.get('state')}`);
    },
  });
  assert.equal(token, 'refresh');
});

// ---------- OneDrive ----------

async function oneDriveSetup(t) {
  const mock = await startMock();
  t.after(() => mock.close());
  const saved = [];
  const onedrive = new OneDrive({ clientId: 'msapp', refreshToken: 'msrefresh0', baseUrl: `${mock.url}/graph`, tokenUrl: `${mock.url}/ms/token`, retryBase: 5, onRefreshToken: (token) => saved.push(token) });
  const gdrive = new GDrive({ clientId: 'c', clientSecret: 's', refreshToken: 'r', baseUrl: mock.url, tokenUrl: `${mock.url}/token`, retryBase: 5, chunkSize: CHUNK });
  const source = mock.addO('root', 'Photos');
  const target = mock.addG('root', 'From OneDrive');
  const events = [];
  const run = (extra) => syncFolders({ source: onedrive, sourceName: 'OneDrive', gdrive, sourceId: `me|${source}`, targetId: target, onEvent: (e) => events.push(e), ...extra });
  return { mock, onedrive, gdrive, source, target, events, run, saved };
}

test('OneDrive: copies the tree with exact names, pages through long folders, then skips everything', async (t) => {
  const { mock, source, target, run, saved } = await oneDriveSetup(t);
  mock.addO(source, 'سفر ۲۰۲۶.jpg', 'photo');
  mock.addO(source, 'b.txt', 'b');
  mock.addO(source, 'c.txt', BIG);
  mock.addO(mock.addO(source, 'Sub folder'), 'd.txt', 'd');
  const first = await run();
  assert.equal(first.status, 'done', first.message);
  assert.deepEqual(mock.tree(target), { 'سفر ۲۰۲۶.jpg': 'photo', 'b.txt': 'b', 'c.txt': BIG, 'Sub folder/': null, 'Sub folder/d.txt': 'd' });
  assert.deepEqual([first.stats.copied, first.stats.folders], [4, 1]);
  const second = await run();
  assert.deepEqual([second.stats.copied, second.stats.skipped], [0, 4]);
  // The rotated refresh token was handed back to be saved.
  assert.deepEqual(saved, ['msrefresh1']);
});

test('OneDrive: is only ever read, and a size mismatch names OneDrive', async (t) => {
  const { mock, source, target, events, run } = await oneDriveSetup(t);
  mock.addO(source, 'a.txt', 'longer text');
  mock.addG(target, 'a.txt', 'old');
  const result = await run();
  assert.equal(result.stats.differing, 1);
  assert.match(events.find((e) => e.attention).attention, /^Different size: OneDrive 11 bytes, Google Drive 3 bytes/);
  for (const request of mock.log.filter((r) => r.includes('/graph/'))) assert.match(request, /^GET /);
  assert.deepEqual(mock.tree(target), { 'a.txt': 'old' });
});

test('OneDrive: a shared folder you added is copied; a OneNote notebook is reported, not copied', async (t) => {
  const { mock, source, target, events, run } = await oneDriveSetup(t);
  const theirs = mock.addO('elsewhere', 'Their folder', undefined, { drive: 'friend' });
  mock.addO(theirs, 'shared.txt', 'shared', { drive: 'friend' });
  mock.addO(source, 'Their folder', undefined, { remote: theirs });
  mock.addO(source, 'Notes', 'x', { package: 'oneNote' });
  const result = await run();
  assert.deepEqual(mock.tree(target), { 'Their folder/': null, 'Their folder/shared.txt': 'shared' });
  assert.deepEqual([result.stats.failed, result.stats.unsupported], [0, 1]);
  assert.match(events.find((e) => e.path === 'Notes').attention, /OneNote notebook/);
});

test('OneDrive: an expired sign-in stops the run with a clear message', async (t) => {
  const { mock, source, run } = await oneDriveSetup(t);
  mock.addO(source, 'a.txt', 'a');
  mock.fail((m, u) => u.pathname === '/ms/token', (req, res) => res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' })));
  const result = await run();
  assert.equal(result.status, 'error');
  assert.match(result.message, /Sign in to OneDrive again/);
});

test('Microsoft sign-in: read-only scope, localhost redirect, no client secret', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const token = await signIn({
    provider: 'microsoft', clientId: 'msapp', tokenUrl: `${mock.url}/ms/token`,
    openBrowser: async (address) => {
      const url = new URL(address);
      assert.equal(url.origin + url.pathname, 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize');
      assert.equal(url.searchParams.get('scope'), 'offline_access User.Read Files.Read.All');
      const redirect = url.searchParams.get('redirect_uri');
      assert.match(redirect, /^http:\/\/localhost:\d+$/);
      await fetch(`${redirect.replace('localhost', '127.0.0.1')}/?code=abc&state=${url.searchParams.get('state')}`);
    },
  });
  assert.equal(token, 'msrefresh1');
});
