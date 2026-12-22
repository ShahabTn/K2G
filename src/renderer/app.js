'use strict';

const $ = (id) => document.getElementById(id);
const api = window.k2g;
let state = null;
let running = false;
const editing = { kdrive: false, google: false };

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
  }
  $('kdriveWho').textContent = `kDrive ${kdrive.driveId}`;
  $('googleWho').textContent = google.email;
  if (!$('kdriveId').value) $('kdriveId').value = kdrive.driveId;
  if (!$('clientId').value) $('clientId').value = google.clientId;
  $('kdriveToken').placeholder = kdrive.connected ? 'Saved (leave empty to keep it)' : '';
  $('clientSecret').placeholder = google.hasSecret ? 'Saved (leave empty to keep it)' : '';

  for (const [key, folder] of [['source', job.source], ['target', job.target], ['logs', job.logs]]) {
    $(`${key}Path`).textContent = folder ? folder.path : 'No folder chosen';
    $(`${key}Path`).classList.toggle('chosen', Boolean(folder));
  }
  $('includeFolder').checked = job.includeFolder;
  $('resultHint').textContent = job.source && job.target
    ? `Result: the contents of “${job.source.name}” go into ${job.target.path}${job.includeFolder ? ` / ${job.source.name}` : ''}`
      + (job.logs ? '' : '. Choose a log folder to start copying.')
    : '';

  $('pickSource').disabled = running || !kdrive.connected;
  $('pickTarget').disabled = running || !google.connected;
  $('pickLogs').disabled = running || !google.connected;
  $('openLogs').hidden = !job.logs;
  $('includeFolder').disabled = running;
  const ready = kdrive.connected && google.connected && job.source && job.target && job.logs;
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
    state = await work();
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

// ---------- folder picker ----------

const picker = { key: '', side: '', trail: [], request: 0 };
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

const PICKER_TITLES = {
  source: 'Copy from which kDrive folder?',
  target: 'Copy into which Google Drive folder?',
  logs: 'Save the logs in which Google Drive folder?',
};

// key: which folder is being chosen (source, target or logs).
function openPicker(key) {
  const side = key === 'source' ? 'kdrive' : 'google';
  picker.key = key;
  picker.side = side;
  picker.trail = [side === 'kdrive' ? { id: '1', name: 'kDrive' } : { id: 'top', name: 'Google Drive', virtual: true }];
  $('pickerTitle').textContent = PICKER_TITLES[key];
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

$('pickSource').addEventListener('click', () => openPicker('source'));
$('pickTarget').addEventListener('click', () => openPicker('target'));
$('pickLogs').addEventListener('click', () => openPicker('logs'));
$('pickerClose').addEventListener('click', () => $('picker').close());
$('pickerSelect').addEventListener('click', () => {
  const folder = current();
  const trail = picker.side === 'google' ? picker.trail.slice(1) : picker.trail;
  const value = { id: folder.id, name: folder.name, path: trail.map((step) => step.name).join(' / ') };
  $('picker').close();
  saveJob({ [picker.key]: value });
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

function showOverall({ percent, files, totalFiles, bytes, totalBytes }) {
  planned = true;
  $('overall').hidden = false;
  $('percent').textContent = `${percent}%`;
  $('bar').value = percent;
  $('overallText').textContent = totalFiles
    ? `${files} of ${totalFiles} files · ${formatBytes(bytes)} of ${formatBytes(totalBytes)}`
    : 'Nothing new to copy';
}

// While the folders are being read the total is not known yet, so the bar just moves.
function showScanning(found) {
  $('overall').hidden = false;
  $('percent').textContent = '';
  $('bar').removeAttribute('value');
  $('overallText').textContent = `Looking through the folders… ${found} file(s) to copy so far`;
}

function showStats(stats) {
  $('stats').hidden = false;
  $('sCopied').textContent = stats.copied;
  $('sSkipped').textContent = stats.skipped;
  $('sFolders').textContent = stats.folders;
  $('sMismatch').textContent = (stats.differing || 0) + (stats.damaged || 0);
  $('sFailed').textContent = stats.failed;
}

const ATTENTION_SHOWN = 500;

function addAttention(path, text) {
  const list = $('attentionList');
  $('attention').hidden = false;
  if (list.children.length < ATTENTION_SHOWN) list.append(element('li', `${path}\n${text}`));
  else if (list.children.length === ATTENTION_SHOWN) list.append(element('li', 'There are more: the log in Google Drive lists all of them.'));
}

let finish = null; // resolves the running start()
let planned = false; // true once the total is known

api.onEvent((event) => {
  if (event.type === 'finished') {
    finish?.(event.result);
    return;
  }
  if (event.type === 'saving-log') {
    showStatus('Saving the log to Google Drive…');
    return;
  }
  if (event.type === 'waiting') {
    showStatus(`Waiting ${Math.ceil(event.ms / 1000)} s (kDrive allows 60 requests a minute)…`);
    return;
  }
  showStats(event.stats);
  if (event.overall) showOverall(event.overall);
  if (event.type === 'scan') {
    showScanning(event.found);
    showStatus(`Looking in ${event.path}`);
  }
  if (event.type === 'progress') {
    const known = event.total > 0;
    showStatus(`${event.phase === 'download' ? 'Downloading' : 'Uploading'} ${event.path} — ${formatBytes(event.done)}${known ? ` of ${formatBytes(event.total)}` : ''}`);
  }
  if (event.type === 'copied') addActivity(`Copied  ${event.path}`);
  if (event.type === 'planned') addActivity(`Would copy  ${event.path}`);
  if (event.type === 'folder') addActivity(`New folder  ${event.path}`);
  if (event.type === 'skipped') addActivity(`Already there  ${event.path}`, 'skipped');
  if (event.type === 'damaged') addActivity(`Does not match  ${event.path}`, 'failed');
  if (event.attention) addAttention(event.path, event.attention);
  if (event.type === 'failed') addActivity(`Failed  ${event.path}: ${event.message}`, 'failed');
});

async function start(preview) {
  running = true;
  $('activity').replaceChildren();
  $('activity').hidden = true;
  $('attentionList').replaceChildren();
  $('attention').hidden = true;
  $('copiedLabel').textContent = preview ? 'To copy' : 'Copied';
  showStats({ copied: 0, skipped: 0, folders: 0, failed: 0 });
  showStatus('Starting…');
  planned = false;
  showScanning(0);
  render();
  try {
    const finished = new Promise((resolve) => { finish = resolve; });
    await api.start({ preview }); // rejects if the run could not start
    const { status, message, stats, log } = await finished;
    showStats(stats);
    // Everything that is listed under "Needs your attention".
    const open = stats.differing + stats.damaged + stats.failed;
    const note = open ? ` ${open} item(s) need your attention, listed below.` : '';
    if (status === 'error') showStatus(`Stopped: ${message}`, true);
    else if (status === 'cancelled') showStatus(`Cancelled. The next run continues with what is left.${note}`);
    else if (preview) showStatus(`Check finished. ${stats.copied} file(s), ${formatBytes(stats.bytes)}, would be copied. Nothing was changed.${note}`);
    else if (stats.failed || stats.damaged) showStatus(`Finished, but not everything was copied correctly. ${stats.copied} file(s) copied.${note}`, true);
    else showStatus(`Done. ${stats.copied} file(s) copied (${formatBytes(stats.bytes)}), ${stats.skipped} already there.${note}`);
    if (log.error) showStatus(`${$('status').textContent}\nThe log could not be saved to Google Drive: ${log.error}`, true);
  } catch (error) {
    showStatus(error.message, true);
  } finally {
    finish = null;
    running = false;
    // A check, or a run that stopped before the total was known, has no percentage to show.
    $('overall').hidden = !planned;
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
  render();
});
