'use strict';
// Daily care of the data folder: a consistent copy of the database (seven
// kept) and the removal of uploads that nothing refers to any more.
// glyphes/deploy/backup.sh brings the copies to another machine.
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const attachments = require('./attachments');

const KEEP = 7, DAY = 86400000;
function backup(dataDir, now = Date.now()) {
  const dir = path.join(dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `glyphes-${new Date(now).toISOString().slice(0, 10)}.db`), partial = file + '.partial';
  if (fs.existsSync(file)) return null;
  fs.rmSync(partial, { force: true });
  db.run('VACUUM INTO ?', partial);
  fs.chmodSync(partial, 0o600);
  fs.renameSync(partial, file); // a copy with its final name is always complete
  const old = fs.readdirSync(dir).filter(n => /^glyphes-\d{4}-\d{2}-\d{2}\.db$/.test(n)).sort().slice(0, -KEEP);
  for (const name of old) fs.rmSync(path.join(dir, name), { force: true });
  return file;
}
let last = 0;
function tick(dataDir, now = Date.now()) {
  if (now - last < 3600000) return;
  last = now;
  backup(dataDir, now);
  attachments.sweep(now - DAY);
}

module.exports = { tick, backup };
