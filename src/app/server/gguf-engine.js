// @ts-check
'use strict';

// Local llama.cpp engine and GGUF files.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const platformRuntime = require('../../runtime/platform-runtime');
const { ggufTemplateSupportsTools } = require('../../accounts/gguf-tools');
const { splitParts, isContinuationPart } = require('../../services/live-model-catalog');

const { DATA_DIR, app } = require('./environment');
const { SHARED_CONFIG_DEFAULTS } = require('./shared-config');
const { liveCatalog } = require('./model-catalog-routes');

// ---------------------------------------------------------------------------
// LOCAL GGUF ENGINE (llama.cpp) — run GGUF models directly, NO Ollama needed.
// We download the official llama.cpp `llama-server.exe` build that matches the
// machine (CUDA / Vulkan / CPU) into %LOCALAPPDATA%\zaalis\engine, spawn it as a
// child process, and proxy chat to its OpenAI-compatible /v1/chat/completions.
// This is exactly how LM Studio / Jan work, but fully self-contained.
// ---------------------------------------------------------------------------
const MODELS_DIR = path.join(DATA_DIR, 'models');   // installed *.gguf files
const ENGINE_DIR = path.join(DATA_DIR, 'engine');   // extracted llama.cpp builds
const LLAMA_TAG = 'b9690';                          // pinned llama.cpp release
const ENGINE_PORT = 8091;
function ggufModelPath(name) {
  const value = String(name || '');
  if (!value || path.basename(value) !== value || !value.toLowerCase().endsWith('.gguf')) throw new Error('Nom GGUF invalide.');
  return path.join(MODELS_DIR, value);
}

function ensureDir(d) { try { fs.mkdirSync(d, { recursive: true }); } catch { /* the write that follows reports the error */ } }
ensureDir(MODELS_DIR);

// Installed models: a split model is listed once, under its first part, with the
// total size. A set with a missing part cannot load and is not offered.
function listGgufModels() {
  ensureDir(MODELS_DIR);
  const files = fs.readdirSync(MODELS_DIR).filter((f) => f.toLowerCase().endsWith('.gguf'));
  const present = new Set(files);
  return files.filter((f) => !isContinuationPart(f) && splitParts(f).every((part) => present.has(part))).map((name) => {
    let size = 0;
    for (const part of splitParts(name)) { try { size += fs.statSync(path.join(MODELS_DIR, part)).size; } catch { /* missing or unreadable: skipped */ } }
    return { name, size };
  });
}

// Detect the fastest engine variant available on this machine.
let _gpuVariant = null;
function detectEngineVariant() {
  if (_gpuVariant) return _gpuVariant;
  if (process.platform !== 'win32') { _gpuVariant = platformRuntime.detectPosixEngine(); return _gpuVariant; }
  let names = '';
  try {
    names = execSyncSafe('powershell -NoProfile -Command "(Get-CimInstance Win32_VideoController).Name -join \';\'"');
  } catch { /* no answer from this probe: the processor engine is used */ }
  if (!names) { try { names = execSyncSafe('wmic path win32_VideoController get name'); } catch { /* no answer from this probe: the processor engine is used */ } }
  names = (names || '').toLowerCase();
  if (/nvidia|geforce|rtx|quadro|tesla/.test(names)) _gpuVariant = 'cuda';
  else if (/amd|radeon|intel|arc|iris/.test(names)) _gpuVariant = 'vulkan';
  else _gpuVariant = 'cpu';
  return _gpuVariant;
}
function execSyncSafe(cmd) {
  const { execSync } = require('child_process');
  return execSync(cmd, { timeout: 9000, windowsHide: true }).toString();
}

function engineAssetUrls(variant) {
  if (process.platform !== 'win32') return platformRuntime.engineAssets(LLAMA_TAG, platformRuntime.normalizeEngine(variant));
  const base = `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_TAG}/`;
  if (variant === 'cuda') return [
    base + `llama-${LLAMA_TAG}-bin-win-cuda-12.4-x64.zip`,
    base + `cudart-llama-bin-win-cuda-12.4-x64.zip`,   // CUDA runtime DLLs
  ];
  if (variant === 'vulkan') return [base + `llama-${LLAMA_TAG}-bin-win-vulkan-x64.zip`];
  return [base + `llama-${LLAMA_TAG}-bin-win-cpu-x64.zip`];
}

function findExeRecursive(dir, name) {
  let found = null;
  const walk = (d) => {
    if (found) return;
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const fp = path.join(d, e.name);
      if (e.isDirectory()) walk(fp);
      else if (e.name.toLowerCase() === name) { found = fp; return; }
    }
  };
  walk(dir);
  return found;
}

function terminalGgufPullStatus(status) {
  return status === 'success' || status === 'error' || status === 'canceled';
}

function ggufPullSnapshot(task) {
  return {
    id: task.id,
    status: task.status,
    name: task.name,
    repo: task.repo,
    file: task.file,
    completed: task.completed || 0,
    total: task.total || 0,
    error: task.error || '',
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    doneAt: task.doneAt || 0,
  };
}

// Stream a URL to a file; calls onProgress(received, total). Abortable.
async function downloadTo(url, dest, onProgress, signal) {
  const res = await fetch(url, { redirect: 'follow', signal });
  if (res.status === 401 || res.status === 403) throw new Error('Modèle réservé : accepte ses conditions sur huggingface.co, ou choisis un autre dépôt.');
  if (!res.ok || !res.body) throw new Error(`Téléchargement échoué (HTTP ${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  ensureDir(path.dirname(dest));
  const out = fs.createWriteStream(dest);
  let received = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (!out.write(Buffer.from(value))) await new Promise((r) => out.once('drain', () => r()));
      if (onProgress) onProgress(received, total);
    }
  } finally {
    await new Promise((r) => out.end(r));
  }
  // A connection cut short must never leave a truncated file marked as installed.
  if (total && received < total) throw new Error('Téléchargement interrompu avant la fin.');
}

const ggufPullTasks = new Map();

function sweepGgufPullTasks() {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [id, task] of ggufPullTasks) {
    if (task.doneAt && task.doneAt < cutoff) ggufPullTasks.delete(id);
  }
}

function startGgufPullTask({ repo, file, url }) {
  sweepGgufPullTasks();
  // A split model needs all of its parts; a direct URL points at a single file.
  const parts = url || !repo || !file ? [] : splitParts(file);
  const resolveUrl = (part) => `https://huggingface.co/${repo}/resolve/main/${part.split('/').map(encodeURIComponent).join('/')}?download=true`;
  if (!url && repo && file) url = resolveUrl(parts[0]);
  if (!url) throw new Error('url, ou repo+file requis');

  let base = path.basename((parts[0] || file || url).split('?')[0]) || `model-${Date.now()}.gguf`;
  if (!base.toLowerCase().endsWith('.gguf')) base += '.gguf';
  const dest = path.join(MODELS_DIR, base);

  for (const task of ggufPullTasks.values()) {
    if (!terminalGgufPullStatus(task.status) && task.dest === dest) return task;
  }

  const ac = new AbortController();
  const task = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    repo,
    file,
    url,
    name: base,
    dest,
    status: 'queued',
    completed: 0,
    total: 0,
    error: '',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    doneAt: 0,
    ac,
  };
  ggufPullTasks.set(task.id, task);

  const downloads = parts.length > 1
    ? parts.map((part) => ({ url: resolveUrl(part), dest: path.join(MODELS_DIR, path.basename(part)) }))
    : [{ url, dest }];

  task.promise = (async () => {
    try {
      ensureDir(MODELS_DIR);
      let total = 0;
      if (downloads.length > 1) {
        try {
          const quant = (await liveCatalog.ggufFiles(repo)).find((q) => q.file === parts[0]);
          total = quant ? quant.size : 0;
        } catch { /* unavailable: the previous state is kept */ }
      }
      let finished = 0;
      task.status = 'downloading';
      for (const item of downloads) {
        if (fs.existsSync(item.dest)) {
          finished += fs.statSync(item.dest).size;
          task.completed = finished;
          continue;
        }
        const tmp = item.dest + '.part';
        try { fs.unlinkSync(tmp); } catch { /* already gone: nothing left to undo */ }
        try {
          await downloadTo(item.url, tmp, (rec, tot) => {
            task.completed = finished + rec;
            task.total = total || (downloads.length === 1 ? tot : 0) || task.total || 0;
            task.updatedAt = Date.now();
          }, ac.signal);
          fs.renameSync(tmp, item.dest);
        } finally {
          try { fs.unlinkSync(tmp); } catch { /* already gone: nothing left to undo */ }
        }
        finished += fs.statSync(item.dest).size;
        task.completed = finished;
      }
      task.total = finished;
      task.status = 'success';
    } catch (e) {
      task.status = ac.signal.aborted ? 'canceled' : 'error';
      task.error = ac.signal.aborted ? 'Téléchargement annulé.' : ((e && e.message) || String(e));
    } finally {
      task.updatedAt = Date.now();
      task.doneAt = Date.now();
    }
  })();

  return task;
}

// Extract a .zip. Tricky on Windows:
//  - the SYSTEM tar (C:\Windows\System32\tar.exe = bsdtar) reads zip, but a bare
//    "tar" may resolve to Git's GNU tar (no zip support), so we call it by full
//    path. bsdtar also reads "C:\path" as host:path, so we cd into the folder
//    and pass a relative name (no colon).
//  - if that fails, fall back to PowerShell's Expand-Archive (always present).
function extractZip(zipPath, destDir) {
  ensureDir(destDir);
  if (process.platform !== 'win32') return platformRuntime.extractPosix(zipPath, destDir);
  const { execSync } = require('child_process');
  const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  if (fs.existsSync(sysTar)) {
    try {
      execSync(`"${sysTar}" -xf "${path.basename(zipPath)}" -C .`, {
        cwd: path.dirname(zipPath), timeout: 180000, windowsHide: true,
      });
      return;
    } catch { /* fall through to PowerShell */ }
  }
  const q = (s) => s.replace(/'/g, "''");
  const ps = `Expand-Archive -LiteralPath '${q(zipPath)}' -DestinationPath '${q(destDir)}' -Force`;
  execSync(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${ps}"`, { timeout: 300000, windowsHide: true });
}

// Ensure the engine binary for `variant` exists; returns the llama-server.exe path.
// Downloads + extracts on first use, reporting progress via onLog({stage, pct}).
const engineExePaths = {};
async function ensureEngineBinary(variant, onLog) {
  variant = platformRuntime.normalizeEngine(variant, process.platform, detectEngineVariant());
  if (engineExePaths[variant] && fs.existsSync(engineExePaths[variant])) return platformRuntime.executable(engineExePaths[variant]);
  const vdir = path.join(ENGINE_DIR, variant);
  let exe = findExeRecursive(vdir, platformRuntime.engineBinary());
  if (exe) { engineExePaths[variant] = exe; return platformRuntime.executable(exe); }
  ensureDir(vdir);
  const urls = engineAssetUrls(variant);
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    const zip = path.join(vdir, path.basename(url));
    if (onLog) onLog({ stage: 'engine', pct: 0, part: i + 1, parts: urls.length });
    await downloadTo(url, zip, (rec, tot) => {
      if (onLog && tot) onLog({ stage: 'engine', pct: Math.round((rec / tot) * 100), part: i + 1, parts: urls.length });
    });
    if (onLog) onLog({ stage: 'extract', pct: 100, part: i + 1, parts: urls.length });
    extractZip(zip, vdir);
    try { fs.unlinkSync(zip); } catch { /* already gone: nothing left to undo */ }
  }
  exe = findExeRecursive(vdir, platformRuntime.engineBinary());
  if (!exe) throw new Error('llama-server.exe introuvable après extraction.');
  engineExePaths[variant] = exe;
  return platformRuntime.executable(exe);
}

// --- Engine process lifecycle (one model loaded at a time, swapped on demand) ---
let engineProc = null, engineModelFile = null, engineVariant = null, engineStarting = null;

function stopEngine() {
  return new Promise((resolve) => {
    if (!engineProc) return resolve();
    const p = engineProc; engineProc = null; engineModelFile = null;
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    try { p.once('exit', fin); p.kill(); setTimeout(fin, 2000); } catch { fin(); }
  });
}

async function waitForHealth(port, timeoutMs) {
  const t0 = Date.now();
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) { const j = await r.json().catch(() => ({})); if (!j.status || j.status === 'ok') return; }
    } catch { /* unavailable: the previous state is kept */ }
    if (Date.now() - t0 > timeoutMs) throw new Error("Le moteur GGUF n'a pas démarré à temps (modèle trop lourd ?).");
    await new Promise((r) => setTimeout(r, 600));
  }
}

// Track the engine options the running process was started with, so a change in
// context size / GPU layers forces a restart even when the model is unchanged.
let engineOpts = '';
// Whether the loaded model's chat template supports native tool calls,
// read from llama-server's /props once the engine is healthy.
let engineToolSupport = false;

async function readEngineToolSupport() {
  try {
    const answer = await fetch(`http://127.0.0.1:${ENGINE_PORT}/props`, { signal: AbortSignal.timeout(5000) });
    return answer.ok ? ggufTemplateSupportsTools(await answer.json()) : false;
  } catch { return false; }
}

// Make sure the engine is running and serving `modelFile`. Swaps model if needed.
// `opts` = { ctx, gpuLayers } let the user tune context window and VRAM usage.
async function ensureEngine(modelFile, preferredVariant, opts) {
  opts = opts || {};
  const modelPath = ggufModelPath(modelFile);
  if (!fs.existsSync(modelPath)) throw new Error('Modèle GGUF introuvable : ' + modelFile);
  // Normalize options: context (clamped) and GPU layers ('' = all -> 999).
  let ctx = parseInt(opts.ctx, 10); if (!Number.isFinite(ctx) || ctx <= 0) ctx = SHARED_CONFIG_DEFAULTS.ggufCtx;
  ctx = Math.max(512, Math.min(131072, ctx));
  const nglRaw = opts.gpuLayers;
  const ngl = (nglRaw === '' || nglRaw === undefined || nglRaw === null) ? 999 : (parseInt(nglRaw, 10) || 0);
  const desiredVariant = platformRuntime.normalizeEngine(preferredVariant || detectEngineVariant(), process.platform, detectEngineVariant());
  const optsKey = `${ctx}|${ngl}`;
  if (engineProc && engineModelFile === modelFile && engineOpts === optsKey && engineVariant === desiredVariant) return;
  if (engineStarting) { try { await engineStarting; } catch { /* unavailable: the previous state is kept */ } if (engineProc && engineModelFile === modelFile && engineOpts === optsKey && engineVariant === desiredVariant) return; }
  engineStarting = (async () => {
    await stopEngine();
    let variant = desiredVariant;
    let exe;
    try { exe = await ensureEngineBinary(variant); }
    catch (e) { if (variant !== 'cpu') { variant = 'cpu'; exe = await ensureEngineBinary('cpu'); } else throw e; }
    // --jinja renders the model's own chat template, which is what lets
    // llama-server accept `tools` and parse native tool calls (default in
    // recent builds, explicit here so an older engine behaves the same).
    const args = ['-m', modelPath, '--host', '127.0.0.1', '--port', String(ENGINE_PORT), '--ctx-size', String(ctx), '--jinja'];
    // Offload layers to the GPU unless we're on the CPU build or the user capped it at 0.
    if (variant !== 'cpu' && ngl > 0) args.push('-ngl', String(ngl));
    else if (process.platform !== 'win32') args.push('-ngl', '0');
    engineOpts = optsKey;
    const proc = spawn(exe, args, { windowsHide: true, stdio: 'ignore', cwd: path.dirname(exe) });
    proc.on('error', () => {});
    engineProc = proc; engineModelFile = modelFile; engineVariant = variant;
    engineToolSupport = false;
    proc.once('exit', () => { if (engineProc === proc) { engineProc = null; engineModelFile = null; engineToolSupport = false; } });
    await waitForHealth(ENGINE_PORT, 180000);
    engineToolSupport = await readEngineToolSupport();
  })();
  try { await engineStarting; } finally { engineStarting = null; }
}

// GET /api/gguf-models -> installed models + engine status
app.get('/api/gguf-models', (req, res) => {
  try {
    const models = listGgufModels();
    res.json({ models, variant: detectEngineVariant(), running: !!engineProc, current: engineModelFile });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/gguf-engine -> which variant this machine will use + whether installed
app.get('/api/gguf-engine', (req, res) => {
  const variant = detectEngineVariant();
  res.json({
    variant,
    installed: !!findExeRecursive(path.join(ENGINE_DIR, variant), platformRuntime.engineBinary()),
    running: !!engineProc, current: engineModelFile,
  });
});

// POST /api/gguf-load { name, ctx, gpuLayers, variant } -> explicitly load a
// model into memory (LM Studio style). Streams NDJSON: loading -> ready/error.
app.post('/api/gguf-load', async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '');
  res.setHeader('Content-Type', 'application/x-ndjson');
  try { ggufModelPath(name); } catch {
    try { res.write(JSON.stringify({ status: 'error', error: 'Nom de modèle invalide.' }) + '\n'); } catch { /* the client has disconnected */ }
    return res.end();
  }
  // Heartbeat so the client can show progress while the engine boots.
  try { res.write(JSON.stringify({ status: 'loading', name }) + '\n'); } catch { /* the client has disconnected */ }
  const hb = setInterval(() => { try { res.write(JSON.stringify({ status: 'loading', name }) + '\n'); } catch { /* the client has disconnected */ } }, 1500);
  try {
    await ensureEngine(name, b.variant || undefined, { ctx: b.ctx, gpuLayers: b.gpuLayers });
    clearInterval(hb);
    try { res.write(JSON.stringify({ status: 'ready', name, variant: engineVariant, ctx: engineOpts.split('|')[0] }) + '\n'); } catch { /* the client has disconnected */ }
    res.end();
  } catch (e) {
    clearInterval(hb);
    try { res.write(JSON.stringify({ status: 'error', error: (e && e.message) || String(e) }) + '\n'); } catch { /* the client has disconnected */ }
    res.end();
  }
});

// POST /api/gguf-unload -> eject the model currently held in memory.
app.post('/api/gguf-unload', async (req, res) => {
  try { await stopEngine(); res.json({ success: true }); }
  catch (e) { res.status(500).json({ error: (e && e.message) || String(e) }); }
});

// POST /api/gguf-delete { name }
app.post('/api/gguf-delete', async (req, res) => {
  try {
    const name = String((req.body && req.body.name) || '');
    let target;
    try { target = ggufModelPath(name); } catch { return res.status(400).json({ error: 'Nom invalide.' }); }
    if (engineModelFile === name) await stopEngine();
    const [first, ...others] = splitParts(name);
    fs.unlinkSync(target);
    for (const part of others) { if (part !== first) { try { fs.unlinkSync(path.join(MODELS_DIR, part)); } catch { /* already gone: nothing left to undo */ } } }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/gguf-pull?repo=owner/name&file=x.gguf  (or url=<direct>) -> NDJSON progress.
// The download is owned by the server, not by the browser request. Closing the
// catalog/model window only detaches this progress stream; it does not cancel.
app.get('/api/gguf-pull', async (req, res) => {
  res.setHeader('Content-Type', 'application/x-ndjson');
  let task;
  try {
    task = startGgufPullTask({
      repo: String(req.query.repo || '').trim(),
      file: String(req.query.file || '').trim(),
      url: String(req.query.url || '').trim(),
    });
  } catch (e) {
    try { res.write(JSON.stringify({ status: 'error', error: e.message }) + '\n'); } catch { /* the client has disconnected */ }
    try { res.end(); } catch { /* the client has disconnected */ }
    return;
  }

  let closed = false;
  let lastPayload = '';
  const writeSnapshot = () => {
    if (closed) return;
    const payload = JSON.stringify(ggufPullSnapshot(task));
    if (payload === lastPayload && !terminalGgufPullStatus(task.status)) return;
    lastPayload = payload;
    try { res.write(payload + '\n'); } catch { closed = true; }
    if (terminalGgufPullStatus(task.status)) {
      closed = true;
      clearInterval(timer);
      try { res.end(); } catch { /* the client has disconnected */ }
    }
  };
  const timer = setInterval(writeSnapshot, 300);
  req.on('close', () => { closed = true; clearInterval(timer); });
  writeSnapshot();
});

app.get('/api/gguf-pulls', (req, res) => {
  sweepGgufPullTasks();
  res.json({ tasks: Array.from(ggufPullTasks.values()).map(ggufPullSnapshot) });
});

app.post('/api/gguf-pull-cancel', (req, res) => {
  const id = String((req.body && req.body.id) || req.query.id || '').trim();
  const task = ggufPullTasks.get(id);
  if (!task) return res.status(404).json({ error: 'Téléchargement introuvable.' });
  if (!terminalGgufPullStatus(task.status)) task.ac.abort();
  res.json({ success: true, task: ggufPullSnapshot(task) });
});

// GET /api/gguf-engine-pull?variant=cpu|cuda|vulkan -> download the engine, NDJSON progress
app.get('/api/gguf-engine-pull', async (req, res) => {
  res.setHeader('Content-Type', 'application/x-ndjson');
  try {
    const variant = String(req.query.variant || detectEngineVariant());
    await ensureEngineBinary(variant, (p) => { try { res.write(JSON.stringify({ status: p.stage, pct: p.pct, part: p.part, parts: p.parts }) + '\n'); } catch { /* the client has disconnected */ } });
    res.write(JSON.stringify({ status: 'success', variant }) + '\n');
    res.end();
  } catch (e) {
    try { res.write(JSON.stringify({ status: 'error', error: e.message }) + '\n'); } catch { /* the client has disconnected */ }
    try { res.end(); } catch { /* the client has disconnected */ }
  }
});

module.exports = {
  ENGINE_DIR, ENGINE_PORT, detectEngineVariant, ensureEngine, findExeRecursive, ggufModelPath, listGgufModels,
  get engineModelFile() { return engineModelFile; },
  get engineProc() { return engineProc; },
  get engineToolSupport() { return engineToolSupport; },
};
