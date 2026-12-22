// @ts-check
'use strict';

// Installed GGUF files and their downloads. A download belongs to the server:
// closing the window that started it only detaches its progress.

const fs = require('fs');
const path = require('path');
const { download, forget } = require('../../services/model-download');
const { splitParts, isContinuationPart, recommendQuant } = require('../../services/live-model-catalog');
const compatProviders = require('../../accounts/compat-providers');

const { DATA_DIR, app } = require('./environment');
const { liveCatalog } = require('./model-catalog-routes');
const { compatKey } = require('./providers');

const MODELS_DIR = path.join(DATA_DIR, 'models');
const SOURCES = path.join(MODELS_DIR, '.sources.json');
const HF_HOSTS = new Set(['huggingface.co', 'www.huggingface.co', 'hf.co']);
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const bad = (message) => Object.assign(new Error(message), { status: 400 });

function ensureDir(d) { try { fs.mkdirSync(d, { recursive: true }); } catch { /* the write that follows reports the error */ } }
ensureDir(MODELS_DIR);

function ggufModelPath(name) {
  const value = String(name || '');
  if (!value || path.basename(value) !== value || /[\\/:]/.test(value) || !value.toLowerCase().endsWith('.gguf')) throw new Error('Nom GGUF invalide.');
  return path.join(MODELS_DIR, value);
}
// Where each installed file comes from: two repositories often use one name.
function sources() { try { return JSON.parse(fs.readFileSync(SOURCES, 'utf8')) || {}; } catch { return {}; } }
function remember(name, source) {
  const all = sources();
  if (source) all[name] = source; else delete all[name];
  try { fs.writeFileSync(`${SOURCES}.tmp`, JSON.stringify(all, null, 1)); fs.renameSync(`${SOURCES}.tmp`, SOURCES); } catch { /* only used to tell two files apart */ }
}

// Installed models: a split model is listed once, under its first part, with the
// total size. A set with a missing part cannot load and is not offered.
function listGgufModels() {
  ensureDir(MODELS_DIR);
  const files = fs.readdirSync(MODELS_DIR).filter((f) => f.toLowerCase().endsWith('.gguf'));
  const present = new Set(files), from = sources();
  return files.filter((f) => !isContinuationPart(f) && splitParts(f).every((part) => present.has(part))).map((name) => {
    let size = 0;
    for (const part of splitParts(name)) { try { size += fs.statSync(path.join(MODELS_DIR, part)).size; } catch { /* missing or unreadable: skipped */ } }
    return { name, size, ...(from[name] ? { repo: from[name].repo, file: from[name].file } : {}) };
  });
}

// What the user gave: a repository and a file, or any address of huggingface.co
// copied from the browser, or a direct link to a file.
function parseSource({ repo = '', file = '', url = '' }) {
  let link = url || (/^https?:\/\//i.test(file) ? file : /^https?:\/\//i.test(repo) ? repo : '');
  if (link) {
    let address; try { address = new URL(link); } catch { throw bad('Adresse invalide.'); }
    if (address.protocol !== 'https:' || address.username || address.password) throw bad('Seules les adresses HTTPS sont acceptées.');
    if (!HF_HOSTS.has(address.hostname)) return { url: address.href };
    const [owner, name, mode, revision, ...rest] = address.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    repo = `${owner}/${name}`;
    if (['blob', 'resolve', 'tree'].includes(mode)) return checked({ repo, revision: revision || 'main', file: rest.join('/') || (link === file ? '' : file) });
    file = /^https?:/i.test(file) ? '' : file;
  }
  return checked({ repo: repo.replace(/^hf\.co\//, ''), revision: 'main', file });
}
function checked(source) {
  if (!REPO.test(source.repo) || source.repo.includes('..')) throw bad('Dépôt Hugging Face invalide (propriétaire/dépôt).');
  if (source.file && (!/\.gguf$/i.test(source.file) || source.file.split('/').includes('..'))) throw bad('Un fichier .gguf est attendu.');
  return source;
}

const DONE = new Set(['success', 'error', 'canceled']);
const tasks = new Map();
function sweep() {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [id, task] of tasks) if (task.doneAt && task.doneAt < cutoff) tasks.delete(id);
}
const snapshot = ({ id, status, name, repo, file, completed, total, note, error, startedAt, updatedAt, doneAt }) => ({ id, status, name, repo, file, completed, total, note, error, startedAt, updatedAt, doneAt });

// The files to fetch, with the size and fingerprint Hugging Face announces.
async function plan(source, token) {
  if (source.url) {
    const name = decodeURIComponent(path.posix.basename(new URL(source.url).pathname)).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') || `model-${Date.now()}`;
    return [{ url: source.url, name: /\.gguf$/i.test(name) ? name : `${name}.gguf`, size: 0, sha256: '' }];
  }
  if (!source.file) {
    const quant = recommendQuant(await liveCatalog.ggufFiles(source.repo, { token }));
    if (!quant) throw bad('Aucun fichier GGUF utilisable dans ce dépôt.');
    source.file = quant.file;
  }
  // Without the site's list (offline mirror, private repository) the download
  // still works; its content is then only checked for being a GGUF file.
  const facts = source.revision === 'main' ? await liveCatalog.fileFacts(source.repo, { token }).catch(() => new Map()) : new Map();
  return splitParts(source.file).map((file) => ({
    url: `https://huggingface.co/${source.repo}/resolve/${encodeURIComponent(source.revision)}/${file.split('/').map(encodeURIComponent).join('/')}?download=true`,
    name: path.posix.basename(file), size: facts.get(file)?.size || 0, sha256: facts.get(file)?.sha256 || '',
  }));
}

// The name on the disk. Another model may already use it: the repository is
// then put in front, on every part alike.
function placeFiles(files, source) {
  const first = files[0].name, origin = source.repo ? { repo: source.repo, file: source.file } : { repo: '', file: source.url };
  const same = (name) => {
    const known = sources()[name];
    if (known) return known.repo === origin.repo && known.file === origin.file;
    try { const { size } = fs.statSync(path.join(MODELS_DIR, name)); return !files[0].size || size === files[0].size; } catch { return true; }
  };
  const running = (name) => [...tasks.values()].find((task) => !DONE.has(task.status) && task.name === name);
  const free = (name) => { const task = running(name); return task ? task.repo === origin.repo && task.file === origin.file : same(name); };
  const prefix = free(first) ? '' : `${(origin.repo || 'autre').replace('/', '_')}_`;
  if (prefix) for (const file of files) file.name = prefix + file.name;
  return { origin, name: files[0].name, active: running(files[0].name) };
}

async function startGgufPullTask(input, { token = '' } = {}) {
  sweep();
  const source = /** @type {any} */ (parseSource(input));
  const files = await plan(source, token);
  const { origin, name, active } = placeFiles(files, source);
  if (active) return active;
  const stop = new AbortController();
  const task = /** @type {any} */ ({
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, repo: origin.repo, file: origin.file, name,
    status: 'queued', completed: 0, total: files.every((file) => file.size) ? files.reduce((sum, file) => sum + file.size, 0) : 0,
    note: '', error: '', startedAt: Date.now(), updatedAt: Date.now(), doneAt: 0, stop,
  });
  tasks.set(task.id, task);
  const announced = task.total;
  task.promise = (async () => {
    try {
      let finished = 0;
      task.status = 'downloading';
      for (const file of files) {
        const dest = ggufModelPath(file.name);
        const there = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
        // A part whose size is wrong is what an older version left behind.
        if (!there || (file.size && there !== file.size)) {
          await download(file.url, dest, {
            size: file.size, sha256: file.sha256, magic: 'GGUF', signal: stop.signal,
            headers: token && file.url.startsWith('https://huggingface.co/') ? { Authorization: `Bearer ${token}` } : {},
            onNote: (note) => { task.note = note; task.updatedAt = Date.now(); },
            onProgress: (completed, total) => { task.completed = finished + completed; task.total = announced || (files.length === 1 ? total : 0); task.updatedAt = Date.now(); },
          });
        }
        finished += fs.statSync(dest).size;
        task.completed = finished;
      }
      remember(name, origin);
      task.total = finished;
      task.status = 'success';
    } catch (error) {
      if (stop.signal.aborted) for (const file of files) forget(ggufModelPath(file.name));
      task.status = stop.signal.aborted ? 'canceled' : 'error';
      task.error = stop.signal.aborted ? 'Téléchargement annulé.' : error.message || String(error);
    } finally {
      task.note = '';
      task.updatedAt = task.doneAt = Date.now();
    }
  })();
  return task;
}

// Deletes a model with all its parts and what an interrupted download left.
function deleteGgufModel(name) {
  const target = ggufModelPath(name);
  fs.unlinkSync(target);
  for (const part of splitParts(name)) { try { fs.rmSync(path.join(MODELS_DIR, part), { force: true }); forget(path.join(MODELS_DIR, part)); } catch { /* already gone: nothing left to undo */ } }
  remember(name, null);
}

// GET /api/gguf-pull?repo=owner/name&file=x.gguf  (or url=<direct>) -> NDJSON progress.
app.get('/api/gguf-pull', async (req, res) => {
  res.setHeader('Content-Type', 'application/x-ndjson');
  let task;
  try {
    const text = (key) => String(req.query[key] || '').trim();
    task = await startGgufPullTask({ repo: text('repo'), file: text('file'), url: text('url') }, { token: compatKey(req.user, compatProviders.get('huggingface')) });
  } catch (e) { return res.end(JSON.stringify({ status: 'error', error: e.message }) + '\n'); }
  let last = '';
  const tick = () => {
    const payload = JSON.stringify(snapshot(task));
    if (payload !== last) res.write(payload + '\n');
    last = payload;
    if (DONE.has(task.status)) { clearInterval(timer); res.end(); }
  };
  const timer = setInterval(tick, 300);
  res.on('close', () => clearInterval(timer));
  tick();
});
app.get('/api/gguf-pulls', (req, res) => { sweep(); res.json({ tasks: [...tasks.values()].map(snapshot) }); });
app.post('/api/gguf-pull-cancel', (req, res) => {
  const task = tasks.get(String((req.body && req.body.id) || req.query.id || '').trim());
  if (!task) return res.status(404).json({ error: 'Téléchargement introuvable.' });
  if (!DONE.has(task.status)) task.stop.abort(new Error('annulé'));
  res.json({ success: true, task: snapshot(task) });
});

module.exports = { MODELS_DIR, deleteGgufModel, ensureDir, ggufModelPath, listGgufModels, parseSource, startGgufPullTask };
