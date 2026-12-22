'use strict';
// Walks the kDrive folder and creates whatever is missing in Google Drive.

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CancelledError, throwIfAborted } = require('./http');

// The same accented name can be stored two ways (common between Mac and Windows).
const key = (name) => name.normalize('NFC');
const isFatal = (error) => error.fatal || error.status === 401 || error.code === 'ENOSPC' || error.code === 'invalid_grant';

/**
 * @param sourceId  kDrive folder whose CONTENTS are copied
 * @param targetId  Google Drive folder that receives them
 * @param wrapName  if set, copy into a subfolder of this name inside the target
 * @param preview   only report what would be copied
 */
async function syncFolders({ kdrive, gdrive, sourceId, targetId, wrapName = '', preview = false, signal, onEvent = () => {} }) {
  const stats = { folders: 0, filesFound: 0, copied: 0, skipped: 0, failed: 0, bytes: 0, differing: 0 };
  const emit = (type, data) => onEvent({ type, ...data, stats: { ...stats } });
  const tempDir = preview ? null : await fs.mkdtemp(path.join(os.tmpdir(), 'k2g-'));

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
    const total = file.size;
    let lastReport = 0;
    const progress = (phase) => (done) => {
      const now = Date.now();
      if (now - lastReport < 200 && done !== total) return;
      lastReport = now;
      emit('progress', { path: relative, phase, done, total });
    };
    try {
      emit('progress', { path: relative, phase: 'download', done: 0, total });
      const local = await kdrive.download(file, temp, { signal, onBytes: progress('download') });
      const remote = await gdrive.upload(
        { parentId, name: file.name, path: temp, size: local.size, mimeType: file.mimeType, modifiedAt: file.modifiedAt },
        { signal, onBytes: progress('upload') },
      );
      if (remote.md5Checksum && remote.md5Checksum !== local.md5) {
        // Remove only the bad copy made a moment ago, so the next run tries again.
        await gdrive.trash(remote.id, { signal });
        throw new Error('the uploaded copy did not match the original');
      }
      return local.size;
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  async function walk(folderId, targetIds, relative) {
    throwIfAborted(signal);
    emit('scan', { path: relative || '/' });
    const sources = await kdrive.list(folderId, { signal });
    // targetIds is empty in preview mode when the destination folder does not exist yet.
    const existing = await readTarget(targetIds);

    for (const file of sources.filter((item) => !item.isFolder)) {
      throwIfAborted(signal);
      const relativePath = relative + file.name;
      stats.filesFound++;
      const matches = existing.files.get(key(file.name));
      if (matches) {
        stats.skipped++;
        const differs = file.size !== null && matches.every((m) => m.size !== null && m.size !== file.size);
        if (differs) stats.differing++;
        emit('skipped', { path: relativePath, differs });
        continue;
      }
      if (preview) {
        stats.copied++;
        stats.bytes += file.size || 0;
        emit('planned', { path: relativePath });
        continue;
      }
      try {
        stats.bytes += await copyFile(file, targetIds[0], relativePath);
        stats.copied++;
        emit('copied', { path: relativePath });
      } catch (error) {
        throwIfAborted(signal);
        if (isFatal(error)) throw error;
        stats.failed++;
        emit('failed', { path: relativePath, message: error.message });
      }
    }

    for (const folder of sources.filter((item) => item.isFolder)) {
      throwIfAborted(signal);
      const relativePath = `${relative}${folder.name}/`;
      try {
        let ids = (existing.folders.get(key(folder.name)) || []).map((item) => item.id);
        if (!ids.length) {
          if (!preview) ids = [await gdrive.createFolder(targetIds[0], folder.name, { signal })];
          stats.folders++;
          emit('folder', { path: relativePath });
        }
        await walk(folder.id, ids, relativePath);
      } catch (error) {
        throwIfAborted(signal);
        if (isFatal(error)) throw error;
        stats.failed++;
        emit('failed', { path: relativePath, message: error.message });
      }
    }
  }

  try {
    let targets = [targetId];
    if (wrapName) {
      targets = ((await readTarget([targetId])).folders.get(key(wrapName)) || []).map((item) => item.id);
      if (!targets.length) {
        if (!preview) targets = [await gdrive.createFolder(targetId, wrapName, { signal })];
        stats.folders++;
        emit('folder', { path: `${wrapName}/` });
      }
    }
    await walk(sourceId, targets, '');
    return { status: 'done', stats };
  } catch (error) {
    if (error instanceof CancelledError || signal?.aborted) return { status: 'cancelled', stats };
    return { status: 'error', message: error.message, stats };
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  }
}

module.exports = { syncFolders };
