'use strict';

// Downloads one large file and never gives back a bad one: a cut connection is
// resumed where it stopped (even after a restart of the IDE), a silent one is
// noticed, the disk is checked first, and the content is verified at the end.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STALL_MS = 60_000;
const RETRY_MS = [1000, 3000, 8000, 20_000, 45_000, 60_000];
const DISK_MARGIN = 300 * 1024 * 1024;
// `final`: trying again would give the same answer.
const failure = (message, final = false) => Object.assign(new Error(message), { final });
const gigabytes = (bytes) => `${(bytes / 1e9).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Go`;
const pause = (ms, signal) => new Promise((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

function refusal(status) {
  // Hugging Face gives the same answer for a private model and for one that does not exist.
  if (status === 401 || status === 403) return failure('Modèle introuvable ou réservé : vérifiez d’abord son nom. S’il est réservé, acceptez ses conditions sur huggingface.co, puis ajoutez votre clé Hugging Face dans Paramètres → Clés API.', true);
  if (status === 404) return failure('Fichier introuvable à cette adresse.', true);
  return failure(`Téléchargement échoué (HTTP ${status}).`, status < 500 && ![408, 425, 429].includes(status));
}
function diskError(error) {
  if (error.code === 'ENOSPC') return failure('Disque plein : libérez de la place, puis relancez. Le téléchargement reprendra où il en était.', true);
  if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) return failure(`Écriture refusée dans ${path.dirname(error.path || '') || 'le dossier des modèles'}.`, true);
  return error;
}
async function sha256(file, signal) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024, signal })) hash.update(chunk);
  return hash.digest('hex');
}
async function startsWith(file, magic) {
  const handle = await fs.promises.open(file, 'r');
  try { const { buffer } = await handle.read(Buffer.alloc(magic.length), 0, magic.length, 0); return buffer.toString('latin1') === magic; } finally { await handle.close(); }
}

// One connection: adds to `part` what the server sends. Returns the full size.
async function transfer(url, part, { from, etag, headers, signal, stallMs, size, onProgress, onStart, fetchImpl, freeSpace }) {
  const silent = new AbortController();
  let timer;
  const alive = () => { clearTimeout(timer); timer = setTimeout(() => silent.abort(failure('La connexion ne donne plus rien.')), stallMs); };
  alive();
  let handle;
  try {
    const response = await fetchImpl(url, { redirect: 'follow', signal: signal ? AbortSignal.any([signal, silent.signal]) : silent.signal,
      headers: { 'User-Agent': 'zaalis-ide', ...headers, ...(from ? { Range: `bytes=${from}-`, ...(etag ? { 'If-Range': etag } : {}) } : {}) } });
    if (response.status === 416) { fs.rmSync(part, { force: true }); throw failure('Reprise refusée par le serveur.'); }
    if (!response.ok || !response.body) throw refusal(response.status);
    if (/text\/html/i.test(response.headers.get('content-type') || '')) throw failure('Cette adresse est une page web, pas un fichier de modèle.', true);
    const range = /^bytes (\d+)-\d+\/(\d+|\*)/.exec(response.headers.get('content-range') || '');
    // A server that ignores the resume sends everything again.
    const start = response.status === 206 && range && Number(range[1]) === from ? from : 0;
    if (response.status === 206 && !start && from) throw failure('Reprise incohérente du serveur.');
    const length = Number(response.headers.get('content-length')) || 0;
    // With a compressed answer, the length is not that of the file.
    const total = range && range[2] !== '*' ? Number(range[2]) : length && !response.headers.get('content-encoding') ? start + length : size || 0;
    const free = await freeSpace(path.dirname(part));
    if (total && free !== null && total - start + DISK_MARGIN > free) throw failure(`Pas assez de place : il faut ${gigabytes(total - start + DISK_MARGIN)}, il reste ${gigabytes(free)} sur ce disque.`, true);
    onStart(start, response.headers.get('etag') || '');
    handle = await fs.promises.open(part, start ? 'r+' : 'w');
    let at = start;
    for await (const chunk of response.body) {
      alive();
      let done = 0;
      while (done < chunk.length) done += (await handle.write(chunk, done, chunk.length - done, at + done)).bytesWritten;
      at += chunk.length;
      onProgress(at, total);
    }
    if (total && at < total) throw failure('Connexion coupée.');
    return at;
  } catch (error) { throw signal?.aborted ? signal.reason : silent.signal.aborted ? silent.signal.reason : diskError(error); }
  finally { clearTimeout(timer); await handle?.close(); }
}

async function freeSpace(dir) {
  try { const disk = await fs.promises.statfs(dir); return disk.bavail * disk.bsize; } catch { return null; }
}

/**
 * @param {string} url
 * @param {string} dest
 * @param {{ sha256?: string, size?: number, magic?: string, headers?: object, signal?: AbortSignal,
 *   onProgress?: (completed: number, total: number) => void, onNote?: (note: '' | 'retry' | 'verify') => void,
 *   fetchImpl?: typeof fetch, retryMs?: number[], stallMs?: number, freeSpace?: (dir: string) => Promise<number | null> }} [options]
 */
async function download(url, dest, options = {}) {
  const { sha256: expected = '', size = 0, magic = '', signal, onProgress = () => {}, onNote = () => {}, retryMs = RETRY_MS } = options;
  const part = `${dest}.part`, memo = `${dest}.part.json`;
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  // What is already there only counts for the very same file.
  const key = expected || url;
  let etag = '';
  try {
    const known = JSON.parse(fs.readFileSync(memo, 'utf8'));
    if (known.key === key && (expected || known.etag)) etag = known.etag || ''; else fs.rmSync(part, { force: true });
  } catch { fs.rmSync(part, { force: true }); }
  const length = () => { try { return fs.statSync(part).size; } catch { return 0; } };
  let failures = 0, damaged = false;
  for (;;) {
    const before = length();
    try {
      if (!size || before < size) {
        await transfer(url, part, { from: before, etag, headers: options.headers, signal, size, stallMs: options.stallMs || STALL_MS, fetchImpl: options.fetchImpl || fetch, freeSpace: options.freeSpace || freeSpace,
          onProgress: (completed, total) => { onNote(''); onProgress(completed, total); },
          onStart: (_from, tag) => { etag = /^W\//.test(tag) ? '' : tag; fs.writeFileSync(memo, JSON.stringify({ key, etag })); } });
      }
    } catch (error) {
      if (signal?.aborted || error.final) throw error;
      failures = length() > before ? 0 : failures + 1; // it moved forward: the count starts again
      if (failures >= retryMs.length) throw failure(`${error.final === false ? error.message : 'Connexion impossible.'} Relancez l’installation : elle reprendra à ${gigabytes(length())}.`);
      onNote('retry');
      await pause(retryMs[failures], signal);
      continue;
    }
    onNote('verify');
    const good = (!magic || await startsWith(part, magic)) && (!expected || await sha256(part, signal) === expected.toLowerCase());
    if (good) break;
    fs.rmSync(part, { force: true });
    if (!expected) { fs.rmSync(memo, { force: true }); throw failure('Le fichier reçu n’est pas un modèle GGUF.', true); }
    if (damaged) { fs.rmSync(memo, { force: true }); throw failure('Le fichier reçu est abîmé (empreinte différente de celle annoncée). Il a été supprimé.', true); }
    damaged = true;
  }
  fs.renameSync(part, dest);
  fs.rmSync(memo, { force: true });
}
const forget = (dest) => { for (const file of [`${dest}.part`, `${dest}.part.json`]) fs.rmSync(file, { force: true }); };

module.exports = { download, forget };
