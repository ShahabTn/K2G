'use strict';

const { app, BrowserWindow, ipcMain, shell, safeStorage, powerSaveBlocker, dialog, nativeTheme } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Store } = require('./store');
const { KDrive, parseDriveId } = require('../core/kdrive');
const { GDrive } = require('../core/gdrive');
const { signIn } = require('../core/oauth');
const { RateLimiter } = require('../core/http');
const { syncFolders } = require('../core/sync');

const LINKS = {
  kdriveTokens: 'https://manager.infomaniak.com/v3/ng/accounts/token/list',
  googleConsole: 'https://console.cloud.google.com/auth/clients',
};
const PAGE = path.join(__dirname, '..', 'renderer', 'index.html');

// Test hooks: point the app at local stand-in servers. Ignored in the installed app.
const test = app.isPackaged ? {} : {
  kdriveUrl: process.env.K2G_TEST_KDRIVE_URL,
  googleUrl: process.env.K2G_TEST_GOOGLE_URL,
  userData: process.env.K2G_TEST_USER_DATA,
};
if (test.userData) app.setPath('userData', test.userData);

let window = null;
let store = null;
let run = null; // AbortController while copying
let signingIn = null;

// One limiter for the whole app, so browsing and copying share kDrive's allowance.
let waitListener = null;
const kdriveLimiter = new RateLimiter(55, 60000, (ms) => waitListener?.(ms));

function makeKDrive(token, driveId) {
  return new KDrive({
    token: token ?? store.open(store.get('kdrive')?.token),
    driveId: driveId ?? store.get('kdrive')?.driveId,
    limiter: kdriveLimiter,
    ...(test.kdriveUrl ? { baseUrl: test.kdriveUrl } : {}),
  });
}

function makeGDrive(override) {
  const saved = store.get('google') || {};
  return new GDrive({
    clientId: saved.clientId,
    clientSecret: store.open(saved.clientSecret),
    refreshToken: store.open(saved.refreshToken),
    ...(test.googleUrl ? { baseUrl: test.googleUrl, tokenUrl: `${test.googleUrl}/token` } : {}),
    ...override,
  });
}

function publicState() {
  const kdrive = store.get('kdrive') || {};
  const google = store.get('google') || {};
  return {
    kdrive: { connected: Boolean(store.open(kdrive.token)), driveId: kdrive.driveId || '' },
    google: {
      connected: Boolean(store.open(google.refreshToken)),
      email: google.email || '',
      clientId: google.clientId || '',
      hasSecret: Boolean(store.open(google.clientSecret)),
    },
    job: store.get('job') || { source: null, target: null, includeFolder: false },
    running: Boolean(run),
    version: app.getVersion(),
  };
}

function handle(channel, listener) {
  ipcMain.handle(channel, async (event, ...args) => {
    // Only our own page may call these.
    if (event.senderFrame?.url !== pathToFileURL(PAGE).href) throw new Error('Refused');
    try {
      return { ok: true, value: await listener(...args) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
}

function assertIdle() {
  if (run) throw new Error('Wait until the copy has finished, or cancel it');
}

async function browse(side, folderId) {
  if (side === 'kdrive') {
    const items = await makeKDrive().list(folderId || '1');
    return items.filter((item) => item.isFolder).sort((a, b) => a.name.localeCompare(b.name)).map(({ id, name }) => ({ id, name }));
  }
  const gdrive = makeGDrive();
  if (folderId === 'top') {
    return [
      { id: 'root', name: 'My Drive' },
      { id: 'shared-with-me', name: 'Shared with me', virtual: true },
      { id: 'shared-drives', name: 'Shared drives', virtual: true },
    ];
  }
  let folders;
  if (folderId === 'shared-with-me') folders = await gdrive.listSharedWithMe();
  else if (folderId === 'shared-drives') folders = await gdrive.listSharedDrives();
  else folders = await gdrive.listFolders(folderId);
  return folders.sort((a, b) => a.name.localeCompare(b.name)).map(({ id, name }) => ({ id, name }));
}

const stamp = () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
};

async function startRun(preview) {
  assertIdle();
  const job = store.get('job');
  if (!job?.source || !job?.target) throw new Error('Choose both folders first');
  const kdrive = makeKDrive();
  const gdrive = makeGDrive();

  const controller = new AbortController();
  run = controller;
  const blocker = powerSaveBlocker.start('prevent-app-suspension');
  const logs = path.join(app.getPath('userData'), 'logs');
  let log = null;
  try {
    fs.mkdirSync(logs, { recursive: true });
    log = fs.createWriteStream(path.join(logs, `${preview ? 'check' : 'copy'}-${stamp()}.log`));
    log.on('error', () => {});
    log.write(`K2G ${app.getVersion()} ${preview ? 'check (nothing is copied)' : 'copy'}\nFrom kDrive: ${job.source.path}\nTo Google Drive: ${job.target.path}\n\n`);

    const send = (event) => {
      if (window && !window.isDestroyed()) window.webContents.send('run:event', event);
    };
    waitListener = (ms) => send({ type: 'waiting', ms });

    const result = await syncFolders({
      kdrive,
      gdrive,
      sourceId: job.source.id,
      targetId: job.target.id,
      wrapName: job.includeFolder ? job.source.name : '',
      preview,
      signal: controller.signal,
      onEvent: (event) => {
        if (!['progress', 'scan'].includes(event.type)) {
          const note = event.differs ? ' (size differs from kDrive; left as it is)' : event.message ? `: ${event.message}` : '';
          log.write(`${event.type.toUpperCase().padEnd(8)} ${event.path}${note}\n`);
        }
        send(event);
      },
    });
    const s = result.stats;
    log.write(`\n${result.status.toUpperCase()}${result.message ? `: ${result.message}` : ''}\nfiles found ${s.filesFound}, ${preview ? 'to copy' : 'copied'} ${s.copied}, already there ${s.skipped}, failed ${s.failed}, new folders ${s.folders}\n`);
    // Sent on the same channel as the progress events, so it always arrives after them.
    send({ type: 'finished', result });
  } finally {
    log?.end();
    waitListener = null;
    powerSaveBlocker.stop(blocker);
    run = null;
  }
}

function registerHandlers() {
  handle('state:get', () => publicState());

  handle('kdrive:connect', async ({ token, driveId }) => {
    assertIdle();
    const id = parseDriveId(driveId);
    const secret = String(token || '').trim() || store.open(store.get('kdrive')?.token);
    await makeKDrive(secret, id).list('1'); // proves token and ID work before saving
    const changed = store.get('kdrive')?.driveId !== id;
    store.set('kdrive', { driveId: id, token: store.seal(secret) });
    if (changed) store.set('job', { ...publicState().job, source: null });
    return publicState();
  });

  handle('google:connect', async ({ clientId, clientSecret }) => {
    assertIdle();
    signingIn?.abort();
    const controller = new AbortController();
    signingIn = controller;
    const id = String(clientId || '').trim();
    const secret = String(clientSecret || '').trim() || store.open(store.get('google')?.clientSecret);
    const refreshToken = await signIn({ clientId: id, clientSecret: secret, signal: controller.signal, openBrowser: (url) => shell.openExternal(url) });
    const email = await makeGDrive({ clientId: id, clientSecret: secret, refreshToken }).account();
    const previous = store.get('google')?.email;
    store.set('google', { clientId: id, clientSecret: store.seal(secret), refreshToken: store.seal(refreshToken), email });
    if (previous && previous !== email) store.set('job', { ...publicState().job, target: null });
    window?.focus();
    return publicState();
  });

  handle('google:cancel', () => signingIn?.abort());

  handle('disconnect', (side) => {
    assertIdle();
    if (side === 'kdrive') store.set('kdrive', undefined);
    else store.set('google', undefined);
    store.set('job', { ...publicState().job, [side === 'kdrive' ? 'source' : 'target']: null });
    return publicState();
  });

  handle('browse', ({ side, folderId }) => browse(side, folderId));
  handle('google:newFolder', async ({ parentId, name }) => {
    assertIdle();
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Type a folder name');
    return { id: await makeGDrive().createFolder(parentId, clean), name: clean };
  });

  handle('job:save', (job) => {
    assertIdle();
    const folder = (value) => (value ? { id: String(value.id), name: String(value.name), path: String(value.path) } : null);
    store.set('job', { source: folder(job.source), target: folder(job.target), includeFolder: Boolean(job.includeFolder) });
    return publicState();
  });

  handle('run:start', ({ preview }) => startRun(Boolean(preview)));
  handle('run:cancel', () => run?.abort());

  handle('logs:open', async () => {
    const logs = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(logs, { recursive: true });
    await shell.openPath(logs);
  });
  handle('link:open', (name) => {
    if (LINKS[name]) return shell.openExternal(LINKS[name]);
    return undefined;
  });
}

function createWindow() {
  window = new BrowserWindow({
    width: 1080,
    height: 760,
    minWidth: 760,
    minHeight: 560,
    backgroundColor: '#131416',
    title: 'K2G',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.on('close', (event) => {
    if (!run) return;
    const choice = dialog.showMessageBoxSync(window, {
      type: 'question',
      buttons: ['Keep copying', 'Stop and close'],
      defaultId: 0,
      cancelId: 0,
      message: 'K2G is still copying',
      detail: 'Files already copied stay in Google Drive. The next run continues with the rest.',
    });
    if (choice === 0) event.preventDefault();
    else run.abort();
  });
  window.on('closed', () => { window = null; });
  window.loadFile(PAGE);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });
  app.whenReady().then(() => {
    nativeTheme.themeSource = 'dark';
    store = new Store(app.getPath('userData'), safeStorage, { allowPlain: !app.isPackaged });
    registerHandlers();
    createWindow();
    app.on('activate', () => { if (!window) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
