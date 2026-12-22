'use strict';

const fs = require('node:fs');

// Puts a folder that is ready in the place of another. The old one is only
// deleted once the new one is there, and comes back if that fails: a full disk,
// an antivirus or a crash never leaves nothing, or half of something.
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Windows refuses to rename a folder while something still reads one of its files.
function rename(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try { return fs.renameSync(from, to); } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
      wait(100);
    }
  }
}
function replaceDir(fresh, target) {
  const aside = `${target}.old-${process.pid}-${Date.now()}`;
  const had = fs.existsSync(target);
  if (had) rename(target, aside);
  try { rename(fresh, target); } catch (error) { if (had) rename(aside, target); throw error; }
  if (had) fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

module.exports = { replaceDir };
