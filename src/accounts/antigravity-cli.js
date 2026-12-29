'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { buildPrompt, ToolCallParser, chunk, collect, compareVersions } = require('./claude-code');

const MIN_VERSION = '1.5.31';
const INSTALL_URL = 'https://antigravity.google/cli/install.ps1';
const INSTALL_HINT = `irm ${INSTALL_URL} | iex`;
const MODEL = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;
const SETTINGS = JSON.stringify({
  modelProvider: '', useG1Credits: false, toolPermission: 'strict', allowNonWorkspaceAccess: false,
  permissions: { allow: [], ask: [], deny: ['command', 'unsandboxed', 'read_file', 'write_file', 'read_url', 'execute_url', 'download_url', 'mcp'].map(action => action + '(*)') },
});
const active = new Set();
let snapshot = null, pending = null, queued = null, job = null, completions = 0, fallbackNote = null;
// The last connected state, kept between two launches (see claude-code.js).
let stateFile = '', unsureSince = 0;
const UNSURE_GRACE_MS = 2 * 60 * 1000;

function configure({ file } = {}) {
  stateFile = file || '';
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')).status;
    if (saved?.ready && Array.isArray(saved.models) && !snapshot) snapshot = { ...saved, bin: '', at: 0, assumed: true };
  } catch { /* first start */ }
}
function persist(state) {
  if (!stateFile) return;
  const { bin, at, account, ...kept } = state.ready ? state : {};
  try { fs.writeFileSync(stateFile, JSON.stringify({ status: state.ready ? kept : null })); } catch { /* read-only data folder */ }
}

function findBinary() {
  const win = process.platform === 'win32';
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const dirs = [...(process.env.PATH || '').split(path.delimiter), win ? path.join(local, 'agy', 'bin') : path.join(os.homedir(), '.local', 'bin')];
  const candidates = process.env.ZAALIS_AGY_BIN ? [process.env.ZAALIS_AGY_BIN] :
    dirs.filter(Boolean).map(dir => path.join(dir.replace(/^"|"$/g, ''), win ? 'agy.exe' : 'agy'));
  return candidates.find(file => {
    try { return fs.statSync(file).isFile(); } catch { return false; }
  }) || '';
}

function kill(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const terminate = () => child.kill();
    const timer = setTimeout(terminate, 1500);
    const task = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    task.once('error', terminate);
    task.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) terminate();
    });
  } else child.kill('SIGKILL');
}

function launch(bin, args, { timeout = 20000, input, signal } = {}) {
  signal?.throwIfAborted();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:ZAALIS_|AGY_|GOOGLE_|GEMINI_|ANTHROPIC_|OPENAI_)/i.test(key)));
  const cwd = path.join(os.tmpdir(), 'zaalis-antigravity');
  fs.mkdirSync(cwd, { recursive: true });
  const script = /\.js$/i.test(bin);
  const child = spawn(script ? process.execPath : bin, script ? [bin, ...args] : args,
    { env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  active.add(child);
  const stop = () => kill(child);
  signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, timeout);
  let spawnError = false, stderr = '';
  child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-4096); });
  child.on('error', () => { spawnError = true; });
  const done = new Promise(resolve => child.once('close', code => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    active.delete(child);
    resolve({ ok: !spawnError && code === 0, code: spawnError ? null : code, stderr });
  }));
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  return { child, done, stop };
}

async function run(bin, args, options) {
  const { child, done } = launch(bin, args, options);
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout = (stdout + data).slice(-250000); });
  return { ...await done, stdout: stdout.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim() };
}

// `agy models` prints one "slug<TAB>Display name" row per model (older builds
// aligned the columns with spaces instead).
function parseModels(text) {
  const rows = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\S+)(?:\t+|\s{2,})(\S.*?)\s*$/.exec(line);
    if (!match || !MODEL.test(match[1]) || !/[-:]/.test(match[1])) continue;
    rows.set(match[1], { slug: match[1], displayName: match[2] });
  }
  return [...rows.values()];
}

// agy lists one slug per reasoning level ("gemini-4-neon-high" = "Gemini Neon
// (High)"). Like Claude, the model and its reasoning level are chosen apart:
// one row per model, its levels in `efforts`, the real slug in `variants`.
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_SUFFIX = /-(none|minimal|low|medium|high|xhigh|max)$/i;
function groupModels(rows) {
  const groups = new Map();
  for (const row of rows) {
    const effort = (row.slug.match(EFFORT_SUFFIX) || [])[1]?.toLowerCase() || '';
    const base = effort ? row.slug.slice(0, -effort.length - 1) : row.slug;
    const name = effort ? row.displayName.replace(/\s*\([^)]*\)\s*$/, '') || base : row.displayName;
    if (!groups.has(base)) groups.set(base, { slug: base, displayName: name, efforts: [], variants: {} });
    const group = groups.get(base);
    if (effort) { if (!group.efforts.includes(effort)) group.efforts.push(effort); group.variants[effort] = row.slug; }
    else group.variants[''] = row.slug;
  }
  for (const group of groups.values()) group.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  return [...groups.values()];
}

// The real agy slug for a model and a reasoning level. "Default" is the
// model's own unsuffixed slug, else High, else the highest level below it.
function resolveModel(models, model, effort) {
  const wanted = String(effort || '').toLowerCase();
  const row = models.find(item => item.slug === model)
    || models.find(item => Object.values(item.variants).includes(model));
  if (!row) return '';
  if (row.slug !== model) return model; // an exact agy slug (older saved choice)
  if (row.variants[wanted]) return row.variants[wanted];
  if (row.variants['']) return row.variants[''];
  const fallback = row.variants.high || row.variants.medium || row.variants[row.efforts[row.efforts.length - 1]];
  return fallback || '';
}

// `agy usage --json`: groups of models sharing a 5-hour and a weekly limit.
// -> [{ type, group, window, utilization (0..1 used), resetsAt (s), disabled, status }]
function parseQuota(text) {
  let data;
  try { data = JSON.parse(text); } catch { return []; }
  const groups = data?.command?.data?.groups;
  if (!Array.isArray(groups)) return [];
  const limits = [];
  for (const group of groups) {
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const remaining = Number(bucket.remaining_fraction);
      const disabled = bucket.disabled === true;
      const reset = Date.parse(bucket.reset_time || '');
      const utilization = disabled || !Number.isFinite(remaining) ? null : Math.min(1, Math.max(0, 1 - remaining));
      limits.push({
        type: String(bucket.window || bucket.id || ''),
        group: String(group.name || '').slice(0, 80),
        window: String(bucket.window || ''),
        utilization,
        resetsAt: Number.isFinite(reset) ? Math.floor(reset / 1000) : 0,
        disabled,
        status: disabled ? 'disabled' : utilization != null && utilization >= 1 ? 'exceeded' : 'allowed',
        at: Date.now(),
      });
    }
  }
  return limits;
}

async function readQuota(bin) {
  const result = await run(bin, ['--settings', SETTINGS, 'usage', '--json']);
  return result.ok ? parseQuota(result.stdout) : [];
}

async function readStatus() {
  const bin = findBinary();
  const state = { bin, installed: !!bin, ready: false, models: [], quota: '', quotaAvailable: false, reason: 'missing' };
  if (!bin) return state;
  const version = (await run(bin, ['--version'])).stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0];
  state.version = version || '';
  // No version at all: too slow, or being replaced by its own update.
  if (!version) return { ...state, reason: 'update', unsure: true };
  if ( compareVersions(version, MIN_VERSION) < 0) return { ...state, reason: 'update' };
  const auth = await run(bin, ['login', '--status']);
  if (!auth.ok) return { ...state, reason: 'login', unsure: auth.code === null };
  const account = (auth.stdout.match(/signed in as\s+(\S+@\S+?)(?:\s|\.?$|\s*\()/i) || [])[1] || '';
  const [models, quota] = await Promise.all([
    run(bin, ['--settings', SETTINGS, 'models'], { timeout: 45000 }),
    readQuota(bin),
  ]);
  const catalog = models.ok ? groupModels(parseModels(models.stdout)) : [];
  return { ...state, ready: catalog.length > 0, loggedIn: true, account, unsure: !catalog.length, reason: catalog.length ? '' : 'models',
    models: catalog, quota, quotaAvailable: quota.length > 0 };
}

// Quotas move with every answer: read them again in the background.
function refreshQuota() {
  const bin = snapshot?.bin;
  if (!bin) return;
  readQuota(bin).then(quota => {
    if (snapshot && quota.length) Object.assign(snapshot, { quota, quotaAvailable: true });
  }).catch(() => {});
}

// A slow or half-updated program does not disconnect an account that worked a
// moment ago: the known state stands in for it, for two minutes at most.
function settle(result, force) {
  // An explicit check tells the truth about a program that was removed.
  if ((result.unsure || (!result.installed && !force)) && snapshot?.ready) {
    unsureSince ||= Date.now();
    if (Date.now() - unsureSince < UNSURE_GRACE_MS) return { ...snapshot, bin: result.bin || snapshot.bin, assumed: true, at: Date.now() - 27000 };
  } else unsureSince = 0;
  const { unsure, ...state } = result;
  if (!unsure) persist(state);
  return { ...state, at: Date.now() };
}
function status({ force = false } = {}) {
  if (pending) {
    if (!force) return pending;
    // That read began before this request: its answer may be out of date.
    queued ||= pending.catch(() => {}).then(() => { queued = null; return status({ force }); });
    return queued;
  }
  if (!force && snapshot && Date.now() - snapshot.at < 30000) return Promise.resolve(snapshot);
  pending = readStatus().then(result => (snapshot = settle(result, force))).finally(() => { pending = null; });
  return pending;
}
// True while the interface should ask again: nothing is known for sure yet.
function checking() { return !snapshot || !!snapshot.assumed; }

function publicStatus() {
  if (!snapshot || Date.now() - snapshot.at > 5 * 60 * 1000) status().catch(() => {});
  const { bin, at, ...visible } = snapshot || {};
  return { ...visible, installHint: INSTALL_HINT, canAutoInstall: process.platform === 'win32' };
}

function publicJob() {
  return job ? { action: job.action, state: job.state, error: job.error } : null;
}

// Run Google's installer as a script file so its process exit status survives
// and its native setup does not edit the user's shell profile or PATH.
function windowsInstallArgs() {
  const script = `
    $ErrorActionPreference = 'Stop'
    $installer = Join-Path (Get-Location) ('agy-install-' + [guid]::NewGuid().ToString('N') + '.ps1')
    try {
      try {
        Invoke-WebRequest -UseBasicParsing -TimeoutSec 30 -Uri '${INSTALL_URL}' -OutFile $installer
      } catch {
        [Console]::Error.WriteLine('ZAALIS_AGY_DOWNLOAD_FAILED')
        exit 1
      }
      & $installer '--skip-path' '--skip-aliases'
      exit $LASTEXITCODE
    } finally {
      Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue
    }
  `;
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

function installFailure(stderr) {
  if (/ZAALIS_AGY_DOWNLOAD_FAILED|failed to download|failed to fetch/i.test(stderr)) return 'download_failed';
  if (/checksum verification failed/i.test(stderr)) return 'checksum_failed';
  if (/permission|access (is )?denied|accès refusé/i.test(stderr)) return 'permission_denied';
  return 'command_failed';
}

function start(action) {
  if (job?.state === 'running') return publicJob();
  const bin = findBinary();
  const install = action === 'install';
  if (install ? (bin || process.platform !== 'win32') : !bin) throw new Error('Action indisponible pour Antigravity CLI.');
  const command = install ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : bin;
  const args = install ? windowsInstallArgs() : [action];
  const proc = launch(command, args, { timeout: 5 * 60 * 1000 });
  proc.child.stdout.resume();
  const current = job = { action, state: 'running', stop: proc.stop };
  proc.done.then(async ({ ok, stderr }) => {
    try {
      if (current.state !== 'running') return;
      if (!ok) {
        current.error = install ? installFailure(stderr) : 'command_failed';
        current.state = 'error';
      } else {
        const installed = install ? findBinary() : '';
        const version = installed ? await run(installed, ['--version']) : null;
        if (current.state !== 'running') return;
        current.error = install && (!version?.ok || !/\b\d+\.\d+\.\d+\b/.test(version.stdout)) ? 'binary_missing' : '';
        current.state = current.error ? 'error' : 'done';
      }
    } catch {
      if (current.state === 'running') {
        current.error = 'command_failed';
        current.state = 'error';
      }
    } finally {
      // An update keeps the account shown while the new version is read; after a
      // sign-out nothing of it may stay.
      if (action !== 'update' || !snapshot?.ready) { snapshot = null; unsureSince = 0; }
      else snapshot.at = 0;
      if (action === 'logout' && current.state === 'done') persist({});
    }
  });
  return publicJob();
}

function cancel() {
  if (job?.state === 'running') {
    job.state = 'cancelled';
    job.stop();
  }
  return publicJob();
}

function failure(status, message) { return Object.assign(new Error(message), { status }); }

async function* streamCompletion(body, { signal } = {}) {
  const model = String(body.model || '').trim();
  if (!MODEL.test(model)) throw failure(400, 'Modèle Antigravity invalide.');
  const prompt = buildPrompt(body);
  if (Buffer.byteLength(prompt) > 3 * 1024 * 1024) throw failure(413, 'La conversation est trop longue.');
  if (job?.state === 'running') throw failure(409, 'Une action Antigravity est en cours.');
  // A known-good catalog is reused: re-reading it costs seconds on every answer.
  const state = snapshot?.ready ? snapshot : await status();
  const bin = state.bin || findBinary();
  if (!state.ready || !bin) throw failure(503, 'Vérifiez la connexion Antigravity dans Paramètres › Clés et abonnements.');
  const target = resolveModel(state.models, model, body.reasoning_effort);
  if (!target) throw failure(400, 'Ce modèle ne figure pas dans le catalogue Antigravity.');
  if (completions >= 3) throw failure(429, 'Antigravity traite déjà trois demandes.');

  const id = 'chatcmpl-' + randomUUID();
  const parser = new ToolCallParser();
  const args = ['--settings', SETTINGS, '--disable-slash-commands', '--model', target,
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '14m'];
  const input = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
  const proc = launch(bin, args, { input, signal, timeout: 15 * 60 * 1000 });
  completions++;
  const lines = readline.createInterface({ input: proc.child.stdout, crlfDelay: Infinity });
  let result, streamed = false;
  try {
    for await (const line of lines) {
      let packet;
      try { packet = JSON.parse(line); } catch { continue; }
      if (packet.event === 'result') result = packet.result;
      if (packet.event !== 'step_update' || packet.step_update?.step_type !== 'agent_response') continue;
      const delta = packet.step_update.text_delta;
      if (typeof delta !== 'string' || !delta) continue;
      streamed = true;
      const content = parser.push(delta);
      if (content) yield chunk(id, model, { content });
    }
    const processResult = await proc.done;
    if (!processResult.ok || result?.status !== 'SUCCESS') {
      if (signal?.aborted) throw Object.assign(failure(499, 'Demande annulée.'), { code: 'aborted' });
      const details = String(result?.error || processResult.stderr);
      if (/429|rate.limit|quota|resource.exhausted|limit reached|hit your .*limit/i.test(details)) {
        refreshQuota();
        throw Object.assign(failure(429, 'Limite de l’abonnement Gemini atteinte pour ce modèle.'), { code: 'rate_limited' });
      }
      if (/authenticat|not signed in|sign in|login/i.test(details)) {
        snapshot = null;
        throw Object.assign(failure(401, 'Reconnectez votre compte Google dans Paramètres › Clés et abonnements.'), { code: 'not_logged_in' });
      }
      const reason = details.replace(/\s+/g, ' ').trim().slice(0, 240);
      throw Object.assign(failure(502, 'Antigravity CLI n’a pas terminé la réponse' + (reason ? ' : ' + reason : '.')), { code: 'cli_failed' });
    }
    const tail = (streamed ? '' : parser.push(String(result.response || ''))) + parser.finish();
    if (tail) yield chunk(id, model, { content: tail });
    const permitted = new Set((Array.isArray(body.tools) ? body.tools : []).map(tool => tool?.function?.name));
    const calls = parser.calls.filter(call => permitted.has(call.name));
    if (calls.length) yield chunk(id, model, { tool_calls: calls.map((call, index) => ({
      index, id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments },
    })) });
    const tokens = result.usage || {};
    yield chunk(id, model, {}, calls.length ? 'tool_calls' : 'stop', {
      prompt_tokens: tokens.input_tokens || 0, completion_tokens: tokens.output_tokens || 0, total_tokens: tokens.total_tokens || 0,
    });
  } finally {
    lines.close();
    proc.stop();
    completions--;
    refreshQuota();
  }
}

// The cheapest model of the list, at its lowest level, answers the diagnostic's test request.
function diagnosticModel(models) {
  const row = models.find(item => /^gemini-.*helium/i.test(item.slug)) || models.find(item => /^gemini-/i.test(item.slug)) || models[0];
  return row ? { model: row.slug, effort: row.efforts[0] || '' } : { model: '', effort: '' };
}

// Same steps as the Claude diagnostic: program, version, sign-in, catalog,
// one tiny real request, then the quota read after it.
async function diagnose() {
  const started = Date.now();
  const steps = [];
  const add = (id, state, extra = {}) => steps.push({ id, state, ...extra });
  const done = () => ({ ok: steps.every(step => step.state !== 'fail'), steps, ms: Date.now() - started });
  const info = await status({ force: true });
  if (!info.installed) { add('program', 'fail'); return done(); }
  add('program', 'ok', { version: info.version });
  add('version', info.reason === 'update' ? 'fail' : 'ok', { current: info.version, minimum: MIN_VERSION });
  if (info.reason === 'update') return done();
  add('login', info.loggedIn ? 'ok' : 'fail', { account: info.account || '' });
  if (!info.loggedIn) return done();
  add('models', info.models.length ? 'ok' : 'fail', { count: info.models.length });
  if (!info.models.length) return done();
  const { model, effort } = diagnosticModel(info.models);
  const sent = Date.now();
  let first = 0, answer = '', problem = null;
  try {
    for await (const part of streamCompletion({ model, reasoning_effort: effort, stream: true, messages: [{ role: 'user', content: 'Réponds uniquement par : OK' }] })) {
      const delta = part.choices?.[0]?.delta;
      if (delta?.content) { if (!first) first = Date.now() - sent; answer += delta.content; }
    }
  } catch (error) { problem = { code: error.code || 'failed', message: String(error.message || error).slice(0, 300) }; }
  if (problem) add('request', 'fail', { ...problem, ms: Date.now() - sent, model });
  else add('request', answer.trim() ? 'ok' : 'warn', { ms: Date.now() - sent, firstMs: first, model });
  const bin = snapshot?.bin;
  const limits = bin ? await readQuota(bin) : [];
  if (snapshot && limits.length) Object.assign(snapshot, { quota: limits, quotaAvailable: true });
  // Judge the group the Gemini models share; other groups are shown, not judged.
  const usable = limits.filter(item => !item.disabled && item.utilization != null);
  const active = usable.some(item => /gemini/i.test(item.group)) ? usable.filter(item => /gemini/i.test(item.group)) : usable;
  const worst = active.reduce((max, item) => Math.max(max, item.utilization), 0);
  add('quota', !active.length ? 'skip' : worst >= 1 ? 'fail' : worst >= 0.8 ? 'warn' : 'ok', { limits, worst });
  return done();
}

module.exports = {
  configure, checking, status, publicStatus, publicJob, start, cancel, streamCompletion, diagnose, parseModels, parseQuota, groupModels, resolveModel,
  noteFallback: note => { fallbackNote = note; },
  lastFallbackNote: () => fallbackNote,
  collect: (body, options) => collect(body, options, streamCompletion),
  killAll: () => { for (const child of active) kill(child); },
};
