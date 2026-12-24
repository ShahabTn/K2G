'use strict';
// First walks the source folder (kDrive or OneDrive) to find what is missing in Google Drive, then creates it.
// Knowing the whole list before copying is what makes an overall percentage possible.
// THE RULE: nothing is ever deleted or overwritten on either drive. Whatever does not match
// is left alone and reported (the `attention` text on an event), for the person to decide.

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CancelledError, throwIfAborted } = require('./http');

// The same accented name can be stored two ways (common between Mac and Windows).
const key = (name) => name.normalize('NFC');
const isFatal = (error) => error.fatal || error.status === 401 || error.code === 'ENOSPC' || error.code === 'invalid_grant';
// In the percentage a file counts by its size plus a fixed share, so many small files move the bar too.
const FILE_WEIGHT = 500 * 1000;
const bytes = (n) => `${n.toLocaleString('en-US')} bytes`;

// Why an existing file with the same name may not be the same file. Empty if it looks the same.
function mismatch(file, matches, sourceName) {
  if (file.size === null || matches.some((m) => m.size === file.size)) return '';
  const sizes = matches.filter((m) => m.size !== null).map((m) => bytes(m.size));
  if (!sizes.length) return 'Google Drive has this name as a Google document or shortcut, so the two cannot be compared. Both are left as they are.';
  return `Different size: ${sourceName} ${bytes(file.size)}, Google Drive ${sizes.join(' and ')}. Both are left as they are.`;
}

/**
 * @param source    kDrive or OneDrive client (read only: list and download)
 * @param sourceId  folder whose CONTENTS are copied
 * @param targetId  Google Drive folder that receives them
 * @param wrapName  if set, copy into a subfolder of this name inside the target
 * @param preview   only report what would be copied
 */
async function syncFolders({ source: sourceDrive, kdrive, sourceName = 'kDrive', gdrive, sourceId, targetId, wrapName = '', preview = false, signal, onEvent = () => {} }) {
  const reader = sourceDrive || kdrive;
  const stats = { folders: 0, filesFound: 0, copied: 0, skipped: 0, failed: 0, bytes: 0, differing: 0, damaged: 0, unsupported: 0 };
  const tempDir = preview ? null : await fs.mkdtemp(path.join(os.tmpdir(), 'k2g-'));
  const jobs = []; // what is missing, in order: { make: folder } or { file, folder, path }
  const total = { files: 0, bytes: 0, weight: 0 };
  const done = { files: 0, bytes: 0, weight: 0 };
  let copying = false;
  let part = { bytes: 0, weight: 0 }; // the share of the current file already transferred

  const overall = () => ({
    files: done.files,
    totalFiles: total.files,
    bytes: Math.round(done.bytes + part.bytes),
    totalBytes: total.bytes,
    percent: total.weight ? Math.floor((100 * (done.weight + part.weight)) / total.weight) : 100,
  });
  const emit = (type, data) => onEvent({ type, ...data, stats: { ...stats }, ...(copying ? { overall: overall() } : {}) });

  // Lists a destination folder. Several folders can share a name in Drive, so all of them
  // count when checking what exists; anything new goes into the oldest one.
  async function readTarget(ids) {
    const files = new Map();
    const folders = new Map();
    for (const id of ids) {
      for (const item of await gdrive.list(id, { signal })) {
        const map = item.isFolder ? folders : files;
        if (!map.has(key(item.name))) map.set(key(item.name), []);
        map.get(key(item.name)).push(item);
      }
    }
    return { files, folders };
  }

  async function copyFile(file, parentId, relative) {
    const temp = path.join(tempDir, 'transfer.part');
    const size = file.size || 0;
    let lastReport = 0;
    // Downloading is the first half of a file, uploading the second.
    const progress = (phase) => (sent) => {
      const fraction = size ? (Math.min(sent / size, 1) + (phase === 'upload' ? 1 : 0)) / 2 : 0;
      part = { bytes: fraction * size, weight: fraction * (size + FILE_WEIGHT) };
      const now = Date.now();
      if (now - lastReport < 200 && sent !== file.size) return;
      lastReport = now;
      emit('progress', { path: relative, phase, done: sent, total: file.size });
    };
    try {
      emit('progress', { path: relative, phase: 'download', done: 0, total: file.size });
      const local = await reader.download(file, temp, { signal, onBytes: progress('download') });
      const remote = await gdrive.upload(
        { parentId, name: file.name, path: temp, size: local.size, mimeType: file.mimeType, modifiedAt: file.modifiedAt },
        { signal, onBytes: progress('upload') },
      );
      return { size: local.size, damaged: Boolean(remote.md5Checksum) && remote.md5Checksum !== local.md5 };
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  // Finds what is missing. Nothing in Google Drive is touched here.
  async function walk(folderId, target, relative) {
    throwIfAborted(signal);
    emit('scan', { path: relative || '/', found: total.files });
    const sources = await reader.list(folderId, { signal });
    // A folder that does not exist in Google Drive yet has no ids, so nothing in it matches.
    const existing = await readTarget(target.ids);

    for (const file of sources.filter((item) => !item.isFolder)) {
      throwIfAborted(signal);
      const relativePath = relative + file.name;
      stats.filesFound++;
      const matches = existing.files.get(key(file.name));
      if (file.unsupported && !matches) {
        stats.unsupported++;
        emit('unsupported', { path: relativePath, attention: `Not copied: ${file.unsupported}.` });
        continue;
      }
      if (matches) {
        stats.skipped++;
        const attention = file.unsupported ? '' : mismatch(file, matches, sourceName);
        if (attention) stats.differing++;
        emit('skipped', { path: relativePath, ...(attention ? { attention } : {}) });
        continue;
      }
      total.files++;
      total.bytes += file.size || 0;
      total.weight += (file.size || 0) + FILE_WEIGHT;
      jobs.push({ file, folder: target, path: relativePath });
      if (preview) {
        stats.copied++;
        stats.bytes += file.size || 0;
        emit('planned', { path: relativePath });
      }
    }

    for (const folder of sources.filter((item) => item.isFolder)) {
      throwIfAborted(signal);
      const relativePath = `${relative}${folder.name}/`;
      try {
        const ids = (existing.folders.get(key(folder.name)) || []).map((item) => item.id);
        const child = { name: folder.name, parent: target, ids, path: relativePath };
        if (!ids.length) plan(child);
        await walk(folder.id, child, relativePath);
      } catch (error) {
        throwIfAborted(signal);
        if (isFatal(error)) throw error;
        stats.failed++;
        emit('failed', { path: relativePath, message: error.message, attention: `This folder could not be read, so it was not fully copied: ${error.message}` });
      }
    }
  }

  function plan(folder) {
    jobs.push({ make: folder });
    if (preview) {
      stats.folders++;
      emit('folder', { path: folder.path });
    }
  }

  async function create(folder) {
    // Its parent could not be created, which has been reported already.
    if (!folder.parent.ids.length) return;
    try {
      folder.ids = [await gdrive.createFolder(folder.parent.ids[0], folder.name, { signal })];
      stats.folders++;
      emit('folder', { path: folder.path });
    } catch (error) {
      throwIfAborted(signal);
      if (folder.required || isFatal(error)) throw error;
      stats.failed++;
      emit('failed', { path: folder.path, message: error.message, attention: `This folder could not be created, so nothing inside it was copied: ${error.message}` });
    }
  }

  async function copy({ file, folder, path: relativePath }) {
    let outcome = null;
    if (folder.ids.length) {
      try {
        const { size, damaged } = await copyFile(file, folder.ids[0], relativePath);
        if (damaged) {
          stats.damaged++;
          outcome = ['damaged', { path: relativePath, attention: 'The copy just uploaded does not match the original. It is still in Google Drive. To have it copied again, remove that copy yourself, then run K2G.' }];
        } else {
          stats.bytes += size;
          stats.copied++;
          outcome = ['copied', { path: relativePath }];
        }
      } catch (error) {
        throwIfAborted(signal);
        if (isFatal(error)) throw error;
        stats.failed++;
        outcome = ['failed', { path: relativePath, message: error.message, attention: `Not copied: ${error.message}` }];
      }
    }
    // Finished one way or another: it counts towards the percentage.
    part = { bytes: 0, weight: 0 };
    done.files++;
    done.bytes += file.size || 0;
    done.weight += (file.size || 0) + FILE_WEIGHT;
    if (outcome) emit(...outcome);
  }

  try {
    let root = { ids: [targetId] };
    if (wrapName) {
      const ids = ((await readTarget([targetId])).folders.get(key(wrapName)) || []).map((item) => item.id);
      root = { name: wrapName, parent: root, ids, path: `${wrapName}/`, required: true };
      if (!ids.length) plan(root);
    }
    await walk(sourceId, root, '');
    if (!preview) {
      copying = true;
      emit('plan');
      for (const job of jobs) {
        throwIfAborted(signal);
        if (job.make) await create(job.make);
        else await copy(job);
      }
    }
    return { status: 'done', stats };
  } catch (error) {
    if (error instanceof CancelledError || signal?.aborted) return { status: 'cancelled', stats };
    return { status: 'error', message: error.message, stats };
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  }
}

module.exports = { syncFolders };
