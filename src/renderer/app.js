'use strict';

const $ = (id) => document.getElementById(id);
const api = window.k2g;
let state = null;
let running = ''; // the job that is copying, or ''
const editing = { kdrive: false, google: false, onedrive: false };
const SOURCES = { kdrive: 'kDrive', onedrive: 'OneDrive' };
const section = (name) => document.querySelector(`.job[data-job="${name}"]`);
const part = (name, role) => section(name).querySelector(`[data-role="${role}"]`);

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
  const { kdrive, google, onedrive, jobs } = state;
  for (const [side, info] of [['kdrive', kdrive], ['google', google], ['onedrive', onedrive]]) {
    $(`${side}Badge`).textContent = info.connected ? 'Connected' : 'Not connected';
    $(`${side}Badge`).classList.toggle('on', info.connected);
    $(`${side}Fields`).hidden = info.connected && !editing[side];
    $(`${side}Done`).hidden = !info.connected || editing[side];
  }
  $('kdriveWho').textContent = `kDrive ${kdrive.driveId}`;
  $('googleWho').textContent = google.email;
  $('onedriveWho').textContent = onedrive.email;
  if (!$('kdriveId').value) $('kdriveId').value = kdrive.driveId;
  if (!$('clientId').value) $('clientId').value = google.clientId;
  if (!$('msClientId').value) $('msClientId').value = onedrive.clientId;
  $('kdriveToken').placeholder = kdrive.connected ? 'Saved (leave empty to keep it)' : '';
  $('clientSecret').placeholder = google.hasSecret ? 'Saved (leave empty to keep it)' : '';

  for (const name of Object.keys(SOURCES)) {
    const job = jobs[name];
    const sourceOk = state[name].connected;
    for (const key of ['source', 'target', 'logs']) {
      const label = section(name).querySelector(`[data-path="${key}"]`);
      label.textContent = job[key] ? job[key].path : 'No folder chosen';
      label.classList.toggle('chosen', Boolean(job[key]));
      section(name).querySelector(`[data-pick="${key}"]`).disabled = Boolean(running) || !(key === 'source' ? sourceOk : google.connected);
    }
    part(name, 'includeFolder').checked = job.includeFolder;
    part(name, 'includeFolder').disabled = Boolean(running);
    part(name, 'openLogs').hidden = !job.logs;
    let hint = '';
    if (!sourceOk || !google.connected) hint = `Connect ${!sourceOk ? SOURCES[name] : 'Google Drive'} above to use this.`;
    else if (job.source && job.target) {
      hint = `Result: the contents of “${job.source.name}” go into ${job.target.path}${job.includeFolder ? ` / ${job.source.name}` : ''}`
        + (job.logs ? '' : '. Choose a log folder to start copying.');
    }
    part(name, 'hint').textContent = hint;
    const ready = sourceOk && google.connected && job.source && job.target && job.logs;
    part(name, 'copy').disabled = Boolean(running) || !ready;
    part(name, 'preview').disabled = Boolean(running) || !ready;
  }
  $('cancel').hidden = !running;
  document.querySelectorAll('[data-disconnect], [data-edit], #kdriveConnect, #googleConnect, #onedriveConnect').forEach((button) => { button.disabled = Boolean(running); });
}

// ---------- connections ----------

async function connect(side, work) {
  $(`${side}Error`).textContent = '';
  const button = $(`${side}Connect`);
  button.disabled = true;
  const cancel = $(`${side}Cancel`);
  if (cancel) cancel.hidden = false;
  try {
    state = await work();
    editing[side] = false;
    $('kdriveToken').value = '';
    $('clientSecret').value = '';
  } catch (error) {
    if (error.message !== 'Cancelled') $(`${side}Error`).textContent = error.message;
  } finally {
    button.disabled = false;
    if (cancel) cancel.hidden = true;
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
$('onedriveForm').addEventListener('submit', (event) => {
  event.preventDefault();
  connect('onedrive', () => api.connectOneDrive({ clientId: $('msClientId').value }));
});
// Both cancel a sign-in that is waiting for the browser.
$('googleCancel').addEventListener('click', () => api.cancelGoogle());
$('onedriveCancel').addEventListener('click', () => api.cancelGoogle());

document.querySelectorAll('[data-edit]').forEach((button) => button.addEventListener('click', () => {
  editing[button.dataset.edit] = true;
  render();
}));
document.querySelectorAll('[data-disconnect]').forEach((button) => button.addEventListener('click', async () => {
  const side = button.dataset.disconnect;
  const names = { kdrive: 'kDrive', google: 'Google Drive', onedrive: 'OneDrive' };
  if (!window.confirm(`Remove the saved ${names[side]} sign-in from this computer?`)) return;
  try {
    state = await api.disconnect(side);
    $({ kdrive: 'kdriveId', google: 'clientId', onedrive: 'msClientId' }[side]).value = '';
  } catch (error) {
    $(`${side}Error`).textContent = error.message;
  }
  render();
}));
document.querySelectorAll('[data-link]').forEach((button) => button.addEventListener('click', () => api.openLink(button.dataset.link)));

// ---------- folder picker ----------

const picker = { job: '', key: '', side: '', trail: [], request: 0 };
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

const ROOTS = {
  kdrive: { id: '1', name: 'kDrive' },
  onedrive: { id: 'root', name: 'OneDrive' },
  google: { id: 'top', name: 'Google Drive', virtual: true },
};

// key: which folder of the job is being chosen (source, target or logs).
function openPicker(job, key) {
  const side = key === 'source' ? job : 'google';
  Object.assign(picker, { job, key, side, trail: [ROOTS[side]] });
  $('pickerTitle').textContent = {
    source: `Copy from which ${SOURCES[job]} folder?`,
    target: 'Copy into which Google Drive folder?',
    logs: `Save the ${SOURCES[job]} logs in which Google Drive folder?`,
  }[key];
  $('newFolderName').value = '';
  $('picker').showModal();
  showFolder();
}

async function saveJob(name, changes) {
  try {
    state = await api.saveJob({ name, job: { ...state.jobs[name], ...changes } });
  } catch (error) {
    showStatus(error.message, true);
  }
  render();
}

for (const name of Object.keys(SOURCES)) {
  section(name).querySelectorAll('[data-pick]').forEach((button) => button.addEventListener('click', () => openPicker(name, button.dataset.pick)));
  part(name, 'includeFolder').addEventListener('change', (event) => saveJob(name, { includeFolder: event.target.checked }));
  part(name, 'copy').addEventListener('click', () => start(name, false));
  part(name, 'preview').addEventListener('click', () => start(name, true));
  part(name, 'openLogs').addEventListener('click', () => api.openLogs(name));
}
$('pickerClose').addEventListener('click', () => $('picker').close());
$('pickerSelect').addEventListener('click', () => {
  const folder = current();
  const trail = picker.side === 'google' ? picker.trail.slice(1) : picker.trail;
  const value = { id: folder.id, name: folder.name, path: trail.map((step) => step.name).join(' / ') };
  $('picker').close();
  saveJob(picker.job, { [picker.key]: value });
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
  $('sMismatch').textContent = (stats.differing || 0) + (stats.damaged || 0) + (stats.unsupported || 0);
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
  if (event.type === 'unsupported') addActivity(`Not copied  ${event.path}`, 'failed');
  if (event.attention) addAttention(event.path, event.attention);
  if (event.type === 'failed') addActivity(`Failed  ${event.path}: ${event.message}`, 'failed');
});

async function start(name, preview) {
  running = name;
  $('progress').hidden = false;
  $('runTitle').textContent = `${preview ? 'Check' : 'Copy'}: ${SOURCES[name]} → Google Drive`;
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
    await api.start({ job: name, preview }); // rejects if the run could not start
    const { status, message, stats, log } = await finished;
    showStats(stats);
    // Everything that is listed under "Needs your attention".
    const open = stats.differing + stats.damaged + stats.unsupported + stats.failed;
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
    running = '';
    // A check, or a run that stopped before the total was known, has no percentage to show.
    $('overall').hidden = !planned;
    render();
  }
}

$('cancel').addEventListener('click', () => {
  showStatus('Cancelling…');
  api.cancel();
});

api.state().then((value) => {
  state = value;
  running = value.running;
  if (running) $('progress').hidden = false;
  render();
});
