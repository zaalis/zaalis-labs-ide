// @ts-check
'use strict';

// Local llama.cpp engine and GGUF files.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const platformRuntime = require('../../runtime/platform-runtime');
const { ggufTemplateSupportsTools } = require('../../accounts/gguf-tools');
const { download } = require('../../services/model-download');
const { replaceDir } = require('../../services/replace-dir');
const { splitParts } = require('../../services/live-model-catalog');
const ggufProcess = require('../../runtime/gguf-process');

const { DATA_DIR, app } = require('./environment');
const { SHARED_CONFIG_DEFAULTS } = require('./shared-config');
const { MODELS_DIR, deleteGgufModel, ensureDir, ggufModelPath, listGgufModels } = require('./gguf-downloads');

// ---------------------------------------------------------------------------
// LOCAL GGUF ENGINE (llama.cpp) — run GGUF models directly, NO Ollama needed.
// We download the official llama.cpp `llama-server.exe` build that matches the
// machine (CUDA / Vulkan / CPU) into %LOCALAPPDATA%\zaalis\engine, spawn it as a
// child process, and proxy chat to its OpenAI-compatible /v1/chat/completions.
// This is exactly how LM Studio / Jan work, but fully self-contained.
// ---------------------------------------------------------------------------
const ENGINE_DIR = path.join(DATA_DIR, 'engine');   // extracted llama.cpp builds
const LLAMA_TAG = 'b9690';                          // pinned llama.cpp release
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

// Runs a program without freezing the IDE while it works.
const run = (file, args, cwd) => new Promise((resolve, reject) => {
  execFile(file, args, { cwd, windowsHide: true, timeout: 600_000, maxBuffer: 16 * 1024 * 1024, env: platformRuntime.environment() }, (error) => (error ? reject(error) : resolve(undefined)));
});
// On Windows, the system's own tar reads zip files (Git's, often first on the
// PATH, does not) and takes "C:\\path" for a host name: it is called by its full
// path, inside the folder. PowerShell is the way out.
async function extractArchive(archive, into) {
  if (process.platform !== 'win32') {
    return /\.(tar\.gz|tgz)$/i.test(archive) ? run('tar', ['-xzf', archive, '-C', into]) : run('unzip', ['-q', '-o', archive, '-d', into]);
  }
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  try { return await run(tar, ['-xf', path.basename(archive)], into); } catch { /* absent, or too old for zip files */ }
  const quote = (text) => `'${text.replace(/'/g, "''")}'`;
  return run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `Expand-Archive -LiteralPath ${quote(archive)} -DestinationPath ${quote(into)} -Force`], into);
}

// The engine of `variant`, if it is whole. Older versions of the IDE could leave
// the CUDA one without its libraries: it is then installed again.
function installedEngine(variant) {
  const dir = path.join(ENGINE_DIR, variant), exe = findExeRecursive(dir, platformRuntime.engineBinary());
  if (!exe) return '';
  if (variant === 'cuda' && !fs.existsSync(path.join(dir, COMPLETE)) && !fs.readdirSync(path.dirname(exe)).some((name) => /^cublas/i.test(name))
    && !findExeRecursive(dir, 'cublas64_12.dll')) return '';
  return exe;
}
const COMPLETE = '.complete';
const engineInstalls = new Map();
// Downloads and unpacks the engine on first use, reporting through `onLog`.
// Everything is prepared aside: it is either complete or not there.
function ensureEngineBinary(wanted, onLog) {
  const variant = platformRuntime.normalizeEngine(wanted, process.platform, detectEngineVariant());
  const ready = installedEngine(variant);
  if (ready) return Promise.resolve(platformRuntime.executable(ready));
  let job = engineInstalls.get(variant);
  if (!job) {
    job = { listeners: new Set() };
    engineInstalls.set(variant, job);
    job.done = installEngine(variant, (step) => { for (const listener of job.listeners) listener(step); }).finally(() => engineInstalls.delete(variant));
  }
  if (onLog) job.listeners.add(onLog);
  return job.done;
}
async function installEngine(variant, report) {
  const target = path.join(ENGINE_DIR, variant), fresh = `${target}.new`, urls = engineAssetUrls(variant);
  fs.rmSync(fresh, { recursive: true, force: true });
  ensureDir(fresh);
  try {
    for (const [index, url] of urls.entries()) {
      const step = { part: index + 1, parts: urls.length };
      const archive = path.join(ENGINE_DIR, path.basename(url)); // kept outside: a cut download is resumed
      await download(url, archive, { magic: /\.zip$/i.test(url) ? 'PK' : '\x1f\x8b', onProgress: (done, total) => { if (total) report({ stage: 'engine', pct: Math.round((done / total) * 100), ...step }); } });
      report({ stage: 'extract', pct: 100, ...step });
      const inside = path.join(fresh, path.basename(url));
      fs.renameSync(archive, inside);
      await extractArchive(inside, fresh);
      fs.rmSync(inside, { force: true });
    }
    if (!findExeRecursive(fresh, platformRuntime.engineBinary())) throw new Error(`${platformRuntime.engineBinary()} introuvable après extraction.`);
    fs.writeFileSync(path.join(fresh, COMPLETE), LLAMA_TAG);
    replaceDir(fresh, target);
  } catch (error) { fs.rmSync(fresh, { recursive: true, force: true }); throw error; }
  return platformRuntime.executable(findExeRecursive(target, platformRuntime.engineBinary()));
}

// --- Engine process lifecycle (one model loaded at a time, swapped on demand) ---
/** @type {{ port: number, process: import('child_process').ChildProcess, stop: () => Promise<void> } | null} */
let engine = null;
let engineModelFile = null, engineVariant = null;
// What was asked for (variant, context, GPU layers): a change means a restart,
// falling back to the processor does not.
let engineWanted = '';
// Said once, when the model had to run slower than asked.
let engineNotice = '';
// Whether the loaded model's chat template supports native tool calls,
// read from llama-server's /props once the engine is healthy.
let engineToolSupport = false;
let enginePort = ggufProcess.PORT;

function forgetEngine() { engine = null; engineModelFile = null; engineToolSupport = false; }
async function stopEngine() {
  const running = engine;
  forgetEngine();
  if (running) await running.stop();
}

async function readEngineToolSupport() {
  try {
    const answer = await fetch(`http://127.0.0.1:${enginePort}/props`, { signal: AbortSignal.timeout(5000) });
    return answer.ok ? ggufTemplateSupportsTools(await answer.json()) : false;
  } catch { return false; }
}

// Make sure the engine is running and serving `modelFile`. Swaps model if needed.
// `opts` = { ctx, gpuLayers } let the user tune context window and VRAM usage.
// One request at a time: two chats never start two engines.
let engineQueue = Promise.resolve();
function ensureEngine(modelFile, preferredVariant, opts) {
  const turn = engineQueue.then(() => prepareEngine(modelFile, preferredVariant, opts || {}));
  engineQueue = turn.catch(() => {});
  return turn;
}
async function prepareEngine(modelFile, preferredVariant, opts) {
  const modelPath = ggufModelPath(modelFile);
  if (!fs.existsSync(modelPath)) throw new Error('Modèle GGUF introuvable : ' + modelFile);
  // Normalize options: context (clamped) and GPU layers ('' = all -> 999).
  let ctx = parseInt(opts.ctx, 10); if (!Number.isFinite(ctx) || ctx <= 0) ctx = SHARED_CONFIG_DEFAULTS.ggufCtx;
  ctx = Math.max(512, Math.min(131072, ctx));
  const raw = opts.gpuLayers;
  const layers = (raw === '' || raw === undefined || raw === null) ? 999 : (parseInt(raw, 10) || 0);
  const wantedVariant = platformRuntime.normalizeEngine(preferredVariant || detectEngineVariant(), process.platform, detectEngineVariant());
  const wanted = `${wantedVariant}|${ctx}|${layers}`;
  if (engine && engineModelFile === modelFile && engineWanted === wanted) return;
  await stopEngine();
  engineNotice = '';
  const bytes = splitParts(modelFile).reduce((sum, part) => { try { return sum + fs.statSync(path.join(MODELS_DIR, part)).size; } catch { return sum; } }, 0);
  const launch = async (variant, gpuLayers) => {
    const exe = await ensureEngineBinary(variant);
    // --jinja renders the model's own chat template, which is what lets
    // llama-server accept `tools` and parse native tool calls (default in
    // recent builds, explicit here so an older engine behaves the same).
    const args = ['-m', modelPath, '--ctx-size', String(ctx), '--jinja'];
    if (variant !== 'cpu' || process.platform !== 'win32') args.push('-ngl', String(variant === 'cpu' ? 0 : gpuLayers));
    // A slow disk reads 50 MB per second.
    const started = await ggufProcess.start(exe, args, { timeoutMs: Math.max(180_000, bytes / 50_000), env: platformRuntime.environment() });
    engine = started; enginePort = started.port; engineModelFile = modelFile; engineVariant = variant; engineWanted = wanted;
    started.process.once('exit', () => { if (engine === started) forgetEngine(); });
  };
  try { await launch(wantedVariant, layers); } catch (error) {
    if (wantedVariant === 'cpu' || error.retry === false) throw error;
    // The graphics card is what most often fails (driver, memory): the
    // processor is slower, but it answers.
    try { await launch('cpu', 0); } catch (second) { throw second.retry === false ? second : error; }
    engineNotice = `Chargé sur le processeur, plus lent : ${error.message}`;
  }
  engineToolSupport = await readEngineToolSupport();
}

// GET /api/gguf-models -> installed models + engine status
app.get('/api/gguf-models', (req, res) => {
  try {
    const models = listGgufModels();
    res.json({ models, variant: detectEngineVariant(), running: !!engine, current: engineModelFile });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/gguf-engine -> which variant this machine will use + whether installed
app.get('/api/gguf-engine', (req, res) => {
  const variant = detectEngineVariant();
  res.json({
    variant,
    installed: !!installedEngine(variant),
    running: !!engine, current: engineModelFile,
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
    try { res.write(JSON.stringify({ status: 'ready', name, variant: engineVariant, ctx: engineWanted.split('|')[1], notice: engineNotice }) + '\n'); } catch { /* the client has disconnected */ }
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
    if (!fs.existsSync(target)) return res.status(404).json({ error: 'Ce modèle n’est plus sur le disque.' });
    deleteGgufModel(name);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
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
  ENGINE_DIR, detectEngineVariant, ensureEngine, findExeRecursive, ggufModelPath, listGgufModels,
  get enginePort() { return enginePort; },
  get engineModelFile() { return engineModelFile; },
  get engineProc() { return engine && engine.process; },
  get engineToolSupport() { return engineToolSupport; },
};
