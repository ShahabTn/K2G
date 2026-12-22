'use strict';

const $ = (id) => document.getElementById(id);
const api = window.k2g;
let state = null;
let running = false;
const editing = { kdrive: false, google: false };
let view = 'accounts';

const bothConnected = () => state.kdrive.connected && state.google.connected;

function showView(name) {
  view = name;
  render();
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}

function render() {
  const { kdrive, google, job } = state;
  for (const [side, info] of [['kdrive', kdrive], ['google', google]]) {
    $(`${side}Badge`).textContent = info.connected ? 'Connected' : 'Not connected';
    $(`${side}Badge`).classList.toggle('on', info.connected);
    $(`${side}Fields`).hidden = info.connected && !editing[side];
    $(`${side}Done`).hidden = !info.connected || editing[side];
    $(`${side}Dot`).classList.toggle('on', info.connected);
  }
  for (const name of ['copy', 'accounts']) $(`view-${name}`).hidden = view !== name;
  document.querySelectorAll('[data-view]').forEach((button) => button.classList.toggle('on', button.dataset.view === view));
  $('sideStatus').textContent = running ? 'Working…' : bothConnected() ? 'Ready' : 'Connect both drives';
  $('sideStatus').classList.toggle('busy', running);
  $('kdriveWho').textContent = `kDrive ${kdrive.driveId}`;
  $('googleWho').textContent = google.email;
  if (!$('kdriveId').value) $('kdriveId').value = kdrive.driveId;
  if (!$('clientId').value) $('clientId').value = google.clientId;
  $('kdriveToken').placeholder = kdrive.connected ? 'Saved (leave empty to keep it)' : '';
  $('clientSecret').placeholder = google.hasSecret ? 'Saved (leave empty to keep it)' : '';

  for (const [key, folder] of [['source', job.source], ['target', job.target]]) {
    $(`${key}Path`).textContent = folder ? folder.path : 'No folder chosen';
    $(`${key}Path`).classList.toggle('chosen', Boolean(folder));
  }
  $('includeFolder').checked = job.includeFolder;
  $('resultHint').textContent = job.source && job.target
    ? `Result: the contents of “${job.source.name}” go into ${job.target.path}${job.includeFolder ? ` / ${job.source.name}` : ''}`
    : '';

  $('pickSource').disabled = running || !kdrive.connected;
  $('pickTarget').disabled = running || !google.connected;
  $('includeFolder').disabled = running;
  const ready = kdrive.connected && google.connected && job.source && job.target;
  $('copy').disabled = running || !ready;
  $('preview').disabled = running || !ready;
  $('cancel').hidden = !running;
  document.querySelectorAll('[data-disconnect], [data-edit], #kdriveConnect, #googleConnect').forEach((button) => { button.disabled = running; });
}

// ---------- connections ----------

async function connect(side, work) {
  $(`${side}Error`).textContent = '';
  const button = $(`${side}Connect`);
  button.disabled = true;
  if (side === 'google') $('googleCancel').hidden = false;
  try {
    const wasReady = bothConnected();
    state = await work();
    if (!wasReady && bothConnected()) view = 'copy';
    editing[side] = false;
    $(side === 'kdrive' ? 'kdriveToken' : 'clientSecret').value = '';
  } catch (error) {
    if (error.message !== 'Cancelled') $(`${side}Error`).textContent = error.message;
  } finally {
    button.disabled = false;
    if (side === 'google') $('googleCancel').hidden = true;
    render();
  }
}

$('kdriveForm').addEventListener('submit', (event) => {
  event.preventDefault();
  connect('kdrive', () => api.connectKDrive({ token: $('kdriveToken').value, driveId: $('kdriveId').value }));
});
$('googleForm').addEventListener('submit', (event) => {
  event.preventDefault();
  connect('google', () => api.connectGoogle({ clientId: $('clientId').value, clientSecret: $('clientSecret').value }));
});
$('googleCancel').addEventListener('click', () => api.cancelGoogle());

document.querySelectorAll('[data-edit]').forEach((button) => button.addEventListener('click', () => {
  editing[button.dataset.edit] = true;
  render();
}));
document.querySelectorAll('[data-disconnect]').forEach((button) => button.addEventListener('click', async () => {
  const side = button.dataset.disconnect;
  if (!window.confirm(`Remove the saved ${side === 'kdrive' ? 'kDrive' : 'Google Drive'} token from this computer?`)) return;
  try {
    state = await api.disconnect(side);
    $(side === 'kdrive' ? 'kdriveId' : 'clientId').value = '';
  } catch (error) {
    $(`${side}Error`).textContent = error.message;
  }
  render();
}));
document.querySelectorAll('[data-link]').forEach((button) => button.addEventListener('click', () => api.openLink(button.dataset.link)));

document.querySelectorAll('[data-view]').forEach((button) => button.addEventListener('click', () => showView(button.dataset.view)));

// ---------- folder picker ----------

const picker = { side: '', trail: [], request: 0 };
const current = () => picker.trail[picker.trail.length - 1];

async function showFolder() {
  const request = ++picker.request;
  const folder = current();
  $('pickerError').textContent = '';
  $('pickerSelect').disabled = Boolean(folder.virtual);
  $('newFolderForm').hidden = picker.side !== 'google' || Boolean(folder.virtual);

  $('crumbs').replaceChildren(...picker.trail.flatMap((step, index) => {
    const button = element('button', step.name, 'link');
    button.type = 'button';
    button.addEventListener('click', () => {
      picker.trail.length = index + 1;
      showFolder();
    });
    return index ? [element('span', '/'), button] : [button];
  }));

  $('folderList').replaceChildren(element('li', 'Loading…', 'note'));
  try {
    const folders = await api.browse({ side: picker.side, folderId: folder.id });
    if (request !== picker.request) return;
    const rows = folders.map((child) => {
      const item = element('li');
      const button = element('button', `📁 ${child.name}`);
      button.type = 'button';
      button.addEventListener('click', () => {
        picker.trail.push(child);
        showFolder();
      });
      item.append(button);
      return item;
    });
    $('folderList').replaceChildren(...(rows.length ? rows : [element('li', 'No folders inside this one', 'note')]));
  } catch (error) {
    if (request !== picker.request) return;
    $('folderList').replaceChildren();
    $('pickerError').textContent = error.message;
  }
}

function openPicker(side) {
  picker.side = side;
  picker.trail = [side === 'kdrive' ? { id: '1', name: 'kDrive' } : { id: 'top', name: 'Google Drive', virtual: true }];
  $('pickerTitle').textContent = side === 'kdrive' ? 'Copy from which kDrive folder?' : 'Copy into which Google Drive folder?';
  $('newFolderName').value = '';
  $('picker').showModal();
  showFolder();
}

async function saveJob(changes) {
  try {
    state = await api.saveJob({ ...state.job, ...changes });
  } catch (error) {
    showStatus(error.message, true);
  }
  render();
}

$('pickSource').addEventListener('click', () => openPicker('kdrive'));
$('pickTarget').addEventListener('click', () => openPicker('google'));
$('pickerClose').addEventListener('click', () => $('picker').close());
$('pickerSelect').addEventListener('click', () => {
  const folder = current();
  const trail = picker.side === 'google' ? picker.trail.slice(1) : picker.trail;
  const value = { id: folder.id, name: folder.name, path: trail.map((step) => step.name).join(' / ') };
  $('picker').close();
  saveJob(picker.side === 'kdrive' ? { source: value } : { target: value });
});
$('newFolderForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('pickerError').textContent = '';
  const button = event.target.querySelector('button');
  button.disabled = true;
  try {
    const created = await api.newFolder({ parentId: current().id, name: $('newFolderName').value });
    $('newFolderName').value = '';
    picker.trail.push(created);
    await showFolder();
  } catch (error) {
    $('pickerError').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
$('includeFolder').addEventListener('change', (event) => saveJob({ includeFolder: event.target.checked }));

// ---------- copying ----------

function showStatus(text, bad = false) {
  $('status').textContent = text;
  $('status').classList.toggle('bad', bad);
}

function addActivity(text, className) {
  const list = $('activity');
  list.hidden = false;
  const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 30;
  list.append(element('li', text, className));
  while (list.children.length > 500) list.firstChild.remove();
  if (stick) list.scrollTop = list.scrollHeight;
}

function showStats(stats) {
  $('stats').hidden = false;
  $('sCopied').textContent = stats.copied;
  $('sSkipped').textContent = stats.skipped;
  $('sFolders').textContent = stats.folders;
  $('sFailed').textContent = stats.failed;
}

let finish = null; // resolves the running start()

api.onEvent((event) => {
  if (event.type === 'finished') {
    finish?.(event.result);
    return;
  }
  if (event.type === 'waiting') {
    showStatus(`Waiting ${Math.ceil(event.ms / 1000)} s (kDrive allows 60 requests a minute)…`);
    return;
  }
  showStats(event.stats);
  if (event.type === 'scan') showStatus(`Looking in ${event.path}`);
  if (event.type === 'progress') {
    const known = event.total > 0;
    showStatus(`${event.phase === 'download' ? 'Downloading' : 'Uploading'} ${event.path} — ${formatBytes(event.done)}${known ? ` of ${formatBytes(event.total)}` : ''}`);
    $('bar').hidden = !known;
    if (known) $('bar').value = event.done / event.total;
  }
  if (event.type === 'copied') addActivity(`Copied  ${event.path}`);
  if (event.type === 'planned') addActivity(`Would copy  ${event.path}`);
  if (event.type === 'folder') addActivity(`New folder  ${event.path}`);
  if (event.type === 'skipped') addActivity(`Already there  ${event.path}${event.differs ? ' (different size, left as it is)' : ''}`, 'skipped');
  if (event.type === 'failed') addActivity(`Failed  ${event.path}: ${event.message}`, 'failed');
});

async function start(preview) {
  running = true;
  $('activity').replaceChildren();
  $('activity').hidden = true;
  $('copiedLabel').textContent = preview ? 'To copy' : 'Copied';
  showStats({ copied: 0, skipped: 0, folders: 0, failed: 0 });
  showStatus('Starting…');
  render();
  try {
    const finished = new Promise((resolve) => { finish = resolve; });
    await api.start({ preview }); // rejects if the run could not start
    const { status, message, stats } = await finished;
    showStats(stats);
    const differing = stats.differing ? ` ${stats.differing} existing file(s) differ in size from kDrive and were left as they are.` : '';
    if (status === 'error') showStatus(`Stopped: ${message}`, true);
    else if (status === 'cancelled') showStatus('Cancelled. The next run continues with what is left.');
    else if (preview) showStatus(`Check finished. ${stats.copied} file(s), ${formatBytes(stats.bytes)}, would be copied. Nothing was changed.${differing}`);
    else if (stats.failed) showStatus(`Finished, but ${stats.failed} item(s) failed. Run again to retry them.${differing}`, true);
    else showStatus(`Done. ${stats.copied} file(s) copied (${formatBytes(stats.bytes)}), ${stats.skipped} already there.${differing}`);
  } catch (error) {
    showStatus(error.message, true);
  } finally {
    finish = null;
    running = false;
    $('bar').hidden = true;
    render();
  }
}

$('copy').addEventListener('click', () => start(false));
$('preview').addEventListener('click', () => start(true));
$('cancel').addEventListener('click', () => {
  showStatus('Cancelling…');
  api.cancel();
});
$('openLogs').addEventListener('click', () => api.openLogs());

api.state().then((value) => {
  state = value;
  running = value.running;
  view = bothConnected() ? 'copy' : 'accounts';
  render();
});
