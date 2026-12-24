'use strict';
// The text report of one run. It is built in memory and uploaded to Google Drive, never written to disk.

const pad = (n) => String(n).padStart(2, '0');

function createRunLog({ version, preview, job, sourceName = 'kDrive', now = new Date() }) {
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  const lines = [
    `K2G ${version} ${preview ? 'check (nothing is copied)' : 'copy'}, ${day} ${time.replaceAll('-', ':')}`,
    `From ${sourceName}: ${job.source.path}`,
    `To Google Drive: ${job.target.path}`,
    '',
  ];
  const attention = [];
  return {
    name: `K2G ${day} ${time} ${sourceName} ${preview ? 'check' : 'copy'}.txt`,
    add(event) {
      if (['progress', 'scan', 'plan'].includes(event.type)) return;
      const note = event.attention || event.message;
      lines.push(`${event.type.toUpperCase().padEnd(8)} ${event.path}${note ? `: ${note}` : ''}`);
      if (event.attention) attention.push(`${event.path}: ${event.attention}`);
    },
    /** The whole report, closed with the outcome. */
    text({ status, message, stats }) {
      return [
        ...lines,
        '',
        ...(attention.length ? [`NEEDS YOUR ATTENTION (${attention.length})`, ...attention, ''] : []),
        `${status.toUpperCase()}${message ? `: ${message}` : ''}`,
        `files found ${stats.filesFound}, ${preview ? 'to copy' : 'copied'} ${stats.copied}, already there ${stats.skipped}, need a look ${stats.differing + stats.damaged + (stats.unsupported || 0)}, failed ${stats.failed}, new folders ${stats.folders}`,
        'K2G deleted and overwrote nothing.',
        '',
      ].join('\n');
    },
  };
}

module.exports = { createRunLog };
