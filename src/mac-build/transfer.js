// @ts-check
'use strict';

// Sends what changed to the Mac, and brings the results back.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { MacError } = require('./errors');
const { readFile } = require('./project-files');

// A tar archive written here rather than by a program: Windows has no notion
// of the right to execute, and names stay plain UTF-8 bytes whatever the
// language of either system.
function header(name, { size = 0, mode = 0o644, type = '0', link = '' }) {
  const block = Buffer.alloc(512);
  Buffer.from(name, 'utf8').copy(block, 0, 0, 100);
  const octal = (value, at, length) => block.write(value.toString(8).padStart(length - 1, '0') + '\0', at, 'latin1');
  octal(mode, 100, 8); octal(0, 108, 8); octal(0, 116, 8);
  if (size < 0o77777777777) octal(size, 124, 12); else { block[124] = 0x80; block.writeBigUInt64BE(BigInt(size), 128); }
  octal(Math.floor(Date.now() / 1000), 136, 12);
  block.write('        ', 148, 'latin1'); block.write(type, 156, 'latin1');
  Buffer.from(link, 'utf8').copy(block, 157, 0, 100);
  block.write('ustar  \0', 257, 'latin1');
  block.write(block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
  return block;
}
const padding = (size) => Buffer.alloc((512 - (size % 512)) % 512);
function longName(name, type) {
  const data = Buffer.from(name + '\0', 'utf8');
  return Buffer.concat([header('././@LongLink', { size: data.length, type }), data, padding(data.length)]);
}
async function* archive(files, onProgress = (_bytes) => {}) {
  for (const file of files) {
    const extra = [];
    if (Buffer.byteLength(file.path) > 100) extra.push(longName(file.path, 'L'));
    if (file.link && Buffer.byteLength(file.link) > 100) extra.push(longName(file.link, 'K'));
    if (file.link) { yield Buffer.concat([...extra, header(file.path, { type: '2', link: file.link, mode: file.mode })]); continue; }
    if (!file.large) {
      const data = await readFile(file);
      yield Buffer.concat([...extra, header(file.path, file), data, padding(data.length)]);
      onProgress(data.length);
      continue;
    }
    yield Buffer.concat([...extra, header(file.path, file)]);
    const hash = crypto.createHash('sha256'); let sent = 0;
    for await (const chunk of fs.createReadStream(file.absolute)) {
      sent += chunk.length; hash.update(chunk);
      if (sent > file.size) break;
      yield chunk; onProgress(chunk.length);
    }
    if (sent !== file.size || hash.digest('hex') !== file.sha) throw new MacError('project_moved', { message: 'Le projet a changé pendant l’envoi.' });
    yield padding(file.size);
  }
  yield Buffer.alloc(1024);
}

const nul = (list) => list.map((item) => item + '\0').join('');

/**
 * Makes the folder on the Mac identical to the snapshot. The Mac is asked
 * for the hash of what it really has, so an interrupted transfer or a file
 * the build rewrote is repaired, and nothing else is sent again.
 */
async function push(link, mac, key, snapshot, { onProgress = (_done, _total) => {}, signal = null } = {}) {
  const call = (verb, args = [], options = {}) => link.run(mac, verb, [key, ...args], { signal, timeout: 120000, ...options });
  const plain = snapshot.files.filter((file) => !file.link);
  const there = new Map();
  for (const line of (await call('hashes', [], { input: nul(plain.map((file) => file.path)), timeout: 600000 })).stdout.toString('utf8').split('\n')) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (match) there.set(match[2], match[1]);
  }
  const wanted = new Set(snapshot.files.map((file) => file.path));
  const before = (await call('sent')).stdout.toString('utf8').split('\0').filter(Boolean);
  const gone = before.filter((name) => !wanted.has(name));
  if (gone.length) await call('delete', [], { input: nul(gone) });
  const changed = snapshot.files.filter((file) => file.link || there.get(file.path) !== file.sha);
  const total = changed.reduce((sum, file) => sum + file.size, 0);
  // Written first: an interrupted transfer must still know what it left there.
  await call('commit', [], { input: nul([...new Set([...before.filter((name) => wanted.has(name)), ...snapshot.files.map((file) => file.path)])]) });
  if (changed.length) {
    let done = 0;
    onProgress(0, total);
    await call('extract', [], { timeout: 0, input: Readable.from(archive(changed, (bytes) => { done += bytes; onProgress(done, total); }), { objectMode: false, highWaterMark: 256 * 1024 }) });
  }
  return { sent: changed.length, deleted: gone.length, bytes: total };
}

// A name chosen on the Mac becomes a file on Windows.
function localName(name) {
  const clean = path.posix.basename(String(name)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 180) || 'fichier';
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean) ? '_' + clean : clean;
}

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** @returns {Promise<Array<{ remote: string, name: string, size: number, sha: string }>>} */
async function results(link, mac, key, run) {
  const names = new Set(), list = [];
  for (const line of (await link.run(mac, 'files', [key, run])).stdout.toString('utf8').split('\n')) {
    const match = /^([0-9a-f]{64}) (\d+) (.+)$/.exec(line);
    if (!match) continue;
    let name = localName(match[3]);
    while (names.has(name.toLowerCase())) name = '_' + name;
    names.add(name.toLowerCase());
    list.push({ remote: match[3], name, size: Number(match[2]), sha: match[1] });
  }
  return list;
}

// Downloads one file, going on from what a previous attempt received.
async function fetch(link, mac, key, run, file, directory, { onProgress = (_bytes) => {}, signal = null } = {}) {
  const target = path.join(directory, file.name), partial = target + '.part';
  if (fs.existsSync(target) && await hashFile(target) === file.sha) { onProgress(file.size); return target; }
  for (let attempt = 0; attempt < 2; attempt++) {
    let at = fs.statSync(partial, { throwIfNoEntry: false })?.size || 0;
    if (at > file.size) { fs.rmSync(partial); at = 0; }
    if (at < file.size || file.size === 0) {
      const out = await fs.promises.open(partial, 'a');
      try {
        onProgress(at);
        await link.run(mac, 'fetch', [key, run, file.remote, String(at)], { timeout: 0, signal, onData: async (chunk) => { await out.writeFile(chunk); at += chunk.length; onProgress(at); } });
      } catch (error) { throw error.code === 'ENOSPC' ? new MacError('local_disk_full') : error; }
      finally { await out.close(); }
    }
    if (at === file.size && await hashFile(partial) === file.sha) { fs.renameSync(partial, target); return target; }
    fs.rmSync(partial, { force: true });
  }
  throw new MacError('bad_download', { detail: file.name });
}

module.exports = { archive, push, results, fetch, localName, hashFile };
