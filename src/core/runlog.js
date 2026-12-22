'use strict';
// The text report of one run. It is built in memory and uploaded to Google Drive, never written to disk.

const pad = (n) => String(n).padStart(2, '0');

function createRunLog({ version, preview, job, now = new Date() }) {
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  const lines = [
    `K2G ${version} ${preview ? 'check (nothing is copied)' : 'copy'}, ${day} ${time.replaceAll('-', ':')}`,
    `From kDrive: ${job.source.path}`,
    `To Google Drive: ${job.target.path}`,
    '',
  ];
  return {
    name: `K2G ${day} ${time} ${preview ? 'check' : 'copy'}.txt`,
    add(event) {
      if (['progress', 'scan', 'plan'].includes(event.type)) return;
      const note = event.differs ? ' (size differs from kDrive; left as it is)' : event.message ? `: ${event.message}` : '';
      lines.push(`${event.type.toUpperCase().padEnd(8)} ${event.path}${note}`);
    },
    /** The whole report, closed with the outcome. */
    text({ status, message, stats }) {
      return [
        ...lines,
        '',
        `${status.toUpperCase()}${message ? `: ${message}` : ''}`,
        `files found ${stats.filesFound}, ${preview ? 'to copy' : 'copied'} ${stats.copied}, already there ${stats.skipped}, failed ${stats.failed}, new folders ${stats.folders}`,
        '',
      ].join('\n');
    },
  };
}

module.exports = { createRunLog };
