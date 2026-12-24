'use strict';

const { app, BrowserWindow, ipcMain, shell, safeStorage, powerSaveBlocker, dialog, nativeTheme, screen } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Store } = require('./store');
const { KDrive, parseDriveId } = require('../core/kdrive');
const { GDrive } = require('../core/gdrive');
const { OneDrive } = require('../core/onedrive');
const { signIn } = require('../core/oauth');
const { RateLimiter } = require('../core/http');
const { syncFolders } = require('../core/sync');
const { createRunLog } = require('../core/runlog');

const LINKS = {
  kdriveTokens: 'https://manager.infomaniak.com/v3/ng/accounts/token/list',
  googleConsole: 'https://console.cloud.google.com/auth/clients',
  microsoftApps: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
};
const PAGE = path.join(__dirname, '..', 'renderer', 'index.html');

// Test hooks: point the app at local stand-in servers. Ignored in the installed app.
const test = app.isPackaged ? {} : {
  kdriveUrl: process.env.K2G_TEST_KDRIVE_URL,
  googleUrl: process.env.K2G_TEST_GOOGLE_URL,
  onedriveUrl: process.env.K2G_TEST_ONEDRIVE_URL,
  userData: process.env.K2G_TEST_USER_DATA,
};
if (test.userData) app.setPath('userData', test.userData);

let window = null;
let store = null;
let run = null; // AbortController while copying
let runningJob = ''; // which job is copying
let runDone = null; // settles when the run, including saving its log, is over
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

function makeOneDrive(override) {
  const saved = store.get('onedrive') || {};
  return new OneDrive({
    clientId: saved.clientId,
    refreshToken: store.open(saved.refreshToken),
    // Microsoft rotates refresh tokens: save each new one.
    onRefreshToken: (token) => {
      const current = store.get('onedrive');
      if (current?.clientId === saved.clientId) store.set('onedrive', { ...current, refreshToken: store.seal(token) });
    },
    ...(test.onedriveUrl ? { baseUrl: `${test.onedriveUrl}/graph`, tokenUrl: `${test.onedriveUrl}/ms/token` } : {}),
    ...override,
  });
}

// The two copy jobs. Each has its own From, To and Logs folders.
const JOBS = {
  kdrive: { key: 'job', sourceName: 'kDrive', make: () => makeKDrive() }, // "job" is the name older versions used
  onedrive: { key: 'onedriveJob', sourceName: 'OneDrive', make: () => makeOneDrive() },
};
const jobName = (name) => {
  if (!JOBS[name]) throw new Error('Unknown copy job');
  return name;
};
const readJob = (name) => ({ source: null, target: null, logs: null, includeFolder: false, ...store.get(JOBS[name].key) });
const writeJob = (name, changes) => store.set(JOBS[name].key, { ...readJob(name), ...changes });

function publicState() {
  const kdrive = store.get('kdrive') || {};
  const google = store.get('google') || {};
  const onedrive = store.get('onedrive') || {};
  return {
    kdrive: { connected: Boolean(store.open(kdrive.token)), driveId: kdrive.driveId || '' },
    google: {
      connected: Boolean(store.open(google.refreshToken)),
      email: google.email || '',
      clientId: google.clientId || '',
      hasSecret: Boolean(store.open(google.clientSecret)),
    },
    onedrive: { connected: Boolean(store.open(onedrive.refreshToken)), email: onedrive.email || '', clientId: onedrive.clientId || '' },
    jobs: { kdrive: readJob('kdrive'), onedrive: readJob('onedrive') },
    running: run ? runningJob : '',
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
  if (side === 'kdrive' || side === 'onedrive') {
    const items = await (side === 'kdrive' ? makeKDrive().list(folderId || '1') : makeOneDrive().list(folderId || 'root'));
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

async function startRun(name, preview) {
  assertIdle();
  const job = readJob(name);
  const { sourceName } = JOBS[name];
  if (!job.source || !job.target) throw new Error('Choose both folders first');
  if (!job.logs) throw new Error('Choose a Google Drive folder for the logs first');
  const source = JOBS[name].make();
  const gdrive = makeGDrive();

  const controller = new AbortController();
  run = controller;
  runningJob = name;
  let done;
  runDone = new Promise((resolve) => { done = resolve; });
  const blocker = powerSaveBlocker.start('prevent-app-suspension');
  const send = (event) => {
    if (window && !window.isDestroyed()) window.webContents.send('run:event', event);
  };
  try {
    const log = createRunLog({ version: app.getVersion(), preview, job, sourceName });
    waitListener = (ms) => send({ type: 'waiting', ms });

    const result = await syncFolders({
      source,
      sourceName,
      gdrive,
      sourceId: job.source.id,
      targetId: job.target.id,
      wrapName: job.includeFolder ? job.source.name : '',
      preview,
      signal: controller.signal,
      onEvent: (event) => {
        log.add(event);
        send(event);
      },
    });

    // No cancel signal here: a cancelled or failed run needs its log too.
    send({ type: 'saving-log' });
    let saved = { name: log.name };
    try {
      await gdrive.upload({ parentId: job.logs.id, name: log.name, data: Buffer.from(log.text(result)), mimeType: 'text/plain' });
    } catch (error) {
      saved = { error: error.message };
    }
    // Sent on the same channel as the progress events, so it always arrives after them.
    send({ type: 'finished', job: name, result: { ...result, log: saved } });
  } finally {
    waitListener = null;
    powerSaveBlocker.stop(blocker);
    run = null;
    runningJob = '';
    done();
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
    if (changed) writeJob('kdrive', { source: null });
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
    if (previous && previous !== email) for (const name of Object.keys(JOBS)) writeJob(name, { target: null, logs: null });
    window?.focus();
    return publicState();
  });

  handle('onedrive:connect', async ({ clientId }) => {
    assertIdle();
    signingIn?.abort();
    const controller = new AbortController();
    signingIn = controller;
    const id = String(clientId || '').trim();
    const refreshToken = await signIn({
      provider: 'microsoft',
      clientId: id,
      signal: controller.signal,
      openBrowser: (url) => shell.openExternal(url),
      ...(test.onedriveUrl ? { authUrl: `${test.onedriveUrl}/ms/authorize`, tokenUrl: `${test.onedriveUrl}/ms/token` } : {}),
    });
    let latest = refreshToken;
    const email = await makeOneDrive({ clientId: id, refreshToken, onRefreshToken: (token) => { latest = token; } }).account();
    const previous = store.get('onedrive')?.email;
    store.set('onedrive', { clientId: id, refreshToken: store.seal(latest), email });
    if (previous && previous !== email) writeJob('onedrive', { source: null });
    window?.focus();
    return publicState();
  });

  // Cancels a Google or Microsoft sign-in that is waiting for the browser.
  handle('google:cancel', () => signingIn?.abort());

  handle('disconnect', (side) => {
    assertIdle();
    if (!['kdrive', 'google', 'onedrive'].includes(side)) throw new Error('Unknown account');
    store.set(side, undefined);
    if (side === 'google') for (const name of Object.keys(JOBS)) writeJob(name, { target: null, logs: null });
    else writeJob(side, { source: null });
    return publicState();
  });

  handle('browse', ({ side, folderId }) => browse(side, folderId));
  handle('google:newFolder', async ({ parentId, name }) => {
    assertIdle();
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Type a folder name');
    return { id: await makeGDrive().createFolder(parentId, clean), name: clean };
  });

  handle('job:save', ({ name, job }) => {
    assertIdle();
    const folder = (value) => (value ? { id: String(value.id), name: String(value.name), path: String(value.path) } : null);
    store.set(JOBS[jobName(name)].key, { source: folder(job.source), target: folder(job.target), logs: folder(job.logs), includeFolder: Boolean(job.includeFolder) });
    return publicState();
  });

  handle('run:start', ({ job, preview }) => startRun(jobName(job), Boolean(preview)));
  handle('run:cancel', () => run?.abort());

  handle('logs:open', (name) => {
    const id = readJob(jobName(name)).logs?.id;
    if (!id) return undefined;
    return shell.openExternal(id === 'root' ? 'https://drive.google.com/drive/my-drive' : `https://drive.google.com/drive/folders/${encodeURIComponent(id)}`);
  });
  handle('link:open', (name) => {
    if (LINKS[name]) return shell.openExternal(LINKS[name]);
    return undefined;
  });
}

function createWindow() {
  window = new BrowserWindow({
    width: Math.min(1280, screen.getPrimaryDisplay().workAreaSize.width),
    height: Math.min(800, screen.getPrimaryDisplay().workAreaSize.height),
    minWidth: 640,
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
  // Quitting during a run: let it stop and save its log first.
  app.on('will-quit', (event) => {
    if (!run) return;
    event.preventDefault();
    run.abort();
    runDone.then(() => app.quit());
  });
}
