'use strict';

const { claudeCodeModel } = require('./model-catalog');

// Claude subscription (beta channel), through the official Claude Code CLI.
//
// Zaalis never sees the user's Claude credentials and does not imitate any
// client: it runs the `claude` program the user installed and signed in
// themselves (`claude auth login`), in its documented non-interactive mode
// (`claude -p`, stream-json). The Rust core talks chat-completions to a
// loopback adapter in server.js; the adapter calls streamCompletion() below.
//
// Claude Code's own tools are switched off (`--tools ""`): the Zaalis agent
// runs its tools itself. They are offered to the model as a short text
// protocol (<tool_call>{json}</tool_call>) that ToolCallParser turns back into
// OpenAI tool calls.

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}(?:\[1m\])?$/i;
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const MAX_PROMPT_BYTES = 16 * 1024 * 1024;
const MAX_PARALLEL = 3;
const IDLE_MS = 180000;
const TOTAL_MS = 15 * 60 * 1000;
const STATUS_TTL_MS = 20000;
const UNSURE_GRACE_MS = 2 * 60 * 1000;
const SPAWN_RETRIES = 3;
const LOGIN_TTL_MS = 5 * 60 * 1000;
const INSTALL_TTL_MS = 10 * 60 * 1000;
const LATEST_TTL_MS = 6 * 60 * 60 * 1000;
const INSTALL_HINT = 'winget install Anthropic.ClaudeCode';
// Claude Code describes its own empty folder as the working directory, after the
// conversation: without this, the model looks for the project's files there.
const OWN_FOLDER = 'Le bloc « Environment » ajouté par Claude Code (dossier de travail, outils) décrit un dossier technique vide, pas le projet : ignore-le. Les chemins relatifs partent du dossier du projet.';
const SYSTEM_STUB = 'Tu es le moteur de langage d’un environnement de développement. Les consignes complètes, les outils disponibles et la conversation te sont fournis : suis-les à la lettre. Réponds directement. ' + OWN_FOLDER;
const NEXT_ANSWER = 'Écris maintenant la prochaine réponse de l’assistant, sans répéter « [Assistant] ».';

function fail(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

// --- Locating and running the program --------------------------------------

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function findBinary({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  if (env.ZAALIS_CLAUDE_BIN) return isFile(env.ZAALIS_CLAUDE_BIN) ? env.ZAALIS_CLAUDE_BIN : '';
  const name = platform === 'win32' ? 'claude.exe' : 'claude';
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const extra = platform === 'win32'
    ? [path.join(local, 'Microsoft', 'WinGet', 'Links'), path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), path.join(local, 'Programs', 'claude')]
    : [path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), '/usr/local/bin', '/opt/homebrew/bin'];
  const dirs = [...String(env.PATH || env.Path || '').split(path.delimiter), ...extra].filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir.replace(/^"|"$/g, ''), name);
    if (isFile(candidate)) return candidate;
  }
  return '';
}

// The subscription login must be the one used: an API key or a third-party
// endpoint in the environment would silently bill something else.
const STRIPPED_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];
function cleanEnv(env = process.env) {
  const copy = { ...env };
  for (const key of STRIPPED_ENV) delete copy[key];
  return copy;
}

function workDir() {
  const dir = path.join(os.tmpdir(), 'zaalis-claude-code');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ZAALIS_CLAUDE_BIN may name a .js script (used by the tests as a stand-in).
function launch(bin, args, options) {
  return /\.m?js$/i.test(bin) ? spawn(process.execPath, [bin, ...args], options) : spawn(bin, args, options);
}

const active = new Set();
function track(child) {
  active.add(child);
  child.once('close', () => active.delete(child));
  return child;
}
function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    else child.kill('SIGKILL');
  } catch { /* already stopped */ }
}
// Everything started here ends with the IDE.
function killAll() {
  for (const child of [...active]) killTree(child);
  active.clear();
}

function run(bin, args, { timeout = 15000, input = '' } = {}) {
  return new Promise((resolve) => {
    let out = '', err = '', done = false, child;
    const finish = (result) => { if (done) return; done = true; clearTimeout(timer); resolve(result); };
    const timer = setTimeout(() => { killTree(child); finish({ code: -1, stdout: out, stderr: err, timedOut: true }); }, timeout);
    try {
      child = track(launch(bin, args, { env: cleanEnv(), cwd: workDir(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }));
    } catch (error) { return finish({ code: -1, stdout: '', stderr: String(error.message || error) }); }
    child.stdout.on('data', (data) => { out = (out + data).slice(-1000000); });
    child.stderr.on('data', (data) => { err = (err + data).slice(-100000); });
    child.on('error', (error) => finish({ code: -1, stdout: out, stderr: String(error.message || error) }));
    child.on('close', (code) => finish({ code, stdout: out, stderr: err }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// The last list the program gave, for this account. Reading it starts the
// program and can fail (busy, being updated): without a memory of it, no
// model could be chosen until the next successful try.
let catalog = null;
async function modelCatalog() {
  const state = await status();
  if (!state.ready) return [];
  const owner = `${state.account || ''}|${state.plan || ''}`;
  const rows = await readCatalog(state);
  if (rows.length) {
    if (JSON.stringify(catalog) !== JSON.stringify({ owner, rows })) { catalog = { owner, rows }; persist(); }
    return rows;
  }
  return catalog && catalog.owner === owner ? catalog.rows : [];
}
async function readCatalog(state) {
  const input = JSON.stringify({ type: 'control_request', request_id: 'catalog', request: { subtype: 'initialize' } });
  const result = await run(state.path, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--no-session-persistence', '--tools', '', '--setting-sources', ''], { input: input + '\n' });
  for (const line of result.stdout.split('\n')) {
    let packet;
    try { packet = JSON.parse(line); } catch { continue; }
    const rows = packet.response?.response?.models;
    if (packet.response?.request_id !== 'catalog' || !Array.isArray(rows)) continue;
    return rows.filter(row => typeof row?.value === 'string' && MODEL_RE.test(row.value)).map(row => ({
      slug: row.value, ...(row.contextWindow ? { contextWindow: row.contextWindow } : {}), displayName: row.displayName, description: row.description,
      efforts: row.supportsEffort && Array.isArray(row.supportedEffortLevels)
        ? row.supportedEffortLevels.filter(level => EFFORTS.has(level)) : [],
    }));
  }
  return [];
}

// --- Versions ---------------------------------------------------------------
// The latest published version is read from the public npm registry (no
// account data is sent), cached for hours, and silently ignored when offline.

function compareVersions(a, b) {
  const left = String(a).split('.').map((part) => parseInt(part, 10) || 0);
  const right = String(b).split('.').map((part) => parseInt(part, 10) || 0);
  for (let i = 0; i < 3; i += 1) if ((left[i] || 0) !== (right[i] || 0)) return (left[i] || 0) > (right[i] || 0) ? 1 : -1;
  return 0;
}
let latestCache = { at: 0, value: '' };
let latestPending = null;
// The registry can take seconds: only an explicit check waits for it (and skips
// the cache). Otherwise the last known value is used and refreshed behind.
function latestVersion({ force = false } = {}) {
  if (process.env.ZAALIS_CLAUDE_LATEST !== undefined) return Promise.resolve(process.env.ZAALIS_CLAUDE_LATEST);
  if (process.env.ZAALIS_CLAUDE_BIN) return Promise.resolve('');
  if (!force && Date.now() - latestCache.at < LATEST_TTL_MS) return Promise.resolve(latestCache.value);
  if (!latestPending) {
    latestPending = fetchLatest().then((value) => {
      if (statusCache.value && statusCache.value.installed) statusCache.value = withLatest(statusCache.value, value);
      return value;
    }).finally(() => { latestPending = null; });
  }
  return force ? latestPending : Promise.resolve(latestCache.value);
}
async function fetchLatest() {
  let value = '';
  try {
    const response = await fetch('https://registry.npmjs.org/@anthropic-ai/claude-code/latest', { signal: AbortSignal.timeout(4000), headers: { Accept: 'application/json' } });
    if (response.ok) value = (/^\d+\.\d+\.\d+$/.exec(String((await response.json()).version || '')) || [''])[0];
  } catch { /* offline: no update hint */ }
  // A failed lookup is retried soon, a successful one only after hours.
  latestCache = { at: value ? Date.now() : Date.now() - LATEST_TTL_MS + 5 * 60 * 1000, value: value || latestCache.value };
  return latestCache.value;
}

// --- Install and update -----------------------------------------------------
// Only on an explicit click in Settings. Installing uses winget (Anthropic's
// signed package); updating uses `claude update`, or winget for a winget copy.

function isWinget(bin) { return /[\\/]WinGet[\\/]/i.test(String(bin || '')); }
function findWinget() {
  if (process.env.ZAALIS_WINGET_BIN) return isFile(process.env.ZAALIS_WINGET_BIN) ? process.env.ZAALIS_WINGET_BIN : '';
  if (process.platform !== 'win32') return '';
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const dirs = [...String(process.env.PATH || process.env.Path || '').split(path.delimiter), path.join(local, 'Microsoft', 'WindowsApps')].filter(Boolean);
  for (const dir of dirs) { const candidate = path.join(dir.replace(/^"|"$/g, ''), 'winget.exe'); if (isFile(candidate)) return candidate; }
  return '';
}
const WINGET_FLAGS = ['--id', 'Anthropic.ClaudeCode', '-e', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'];
// winget answers 0x8A15002B (no applicable update) when already up to date.
const WINGET_NOTHING_TO_DO = new Set([-1978335189, 2316632107]);

let installJob = null;
const publicInstall = (job) => job ? { id: job.id, action: job.action, state: job.state, error: job.error, version: job.version || '', changed: !!job.changed, log: job.log.slice(-4).join(' ').slice(-300) } : { state: 'none' };
function startInstall(action) {
  if (installJob && installJob.state === 'running') return publicInstall(installJob);
  const bin = findBinary();
  const kind = action === 'update' ? 'update' : 'install';
  const before = statusCache.value ? statusCache.value.version : '';
  if (kind === 'update' && !bin) throw fail(409, 'Claude Code n’est pas installé : installez-le d’abord.', 'not_installed');
  if (kind === 'install' && bin) throw fail(409, 'Claude Code est déjà installé.', 'already_installed');
  const winget = findWinget();
  let command, args;
  if (kind === 'update' && !isWinget(bin)) { command = bin; args = ['update']; }
  else if (winget) { command = winget; args = [kind === 'update' ? 'upgrade' : 'install', ...WINGET_FLAGS]; }
  else throw fail(501, `Installation automatique indisponible (winget introuvable). Lancez manuellement : ${INSTALL_HINT}`, 'no_winget');
  const job = { id: crypto.randomBytes(12).toString('hex'), action: kind, state: 'running', error: '', log: [], child: null };
  installJob = job;
  const child = track(launch(command, args, { env: cleanEnv(), cwd: workDir(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
  job.child = child;
  const settle = (state, error = '') => { if (job.state !== 'running') return; job.state = state; job.error = error; clearTimeout(timer); killTree(child); };
  job.cancel = () => settle('cancelled');
  const timer = setTimeout(() => settle('error', 'L’installation a pris trop de temps et a été arrêtée.'), INSTALL_TTL_MS);
  const onData = (data) => {
    for (const line of String(data).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').split(/[\r\n]+/)) {
      const clean = line.replace(/[\u0000-\u001f]/g, '').trim();
      if (clean.length > 2 && !/^[-\\|/ ]+$/.test(clean)) job.log = [...job.log, clean.slice(0, 160)].slice(-12);
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', () => settle('error', 'Impossible de lancer l’installation.'));
  child.on('close', async (code) => {
    if (job.state !== 'running') return;
    const now = await status({ force: true });
    const okay = code === 0 || WINGET_NOTHING_TO_DO.has(code);
    if (okay && now.installed) {
      // The program follows its own release channel, which can be behind the
      // registry: do not keep announcing an update it does not offer.
      if (kind === 'update' && now.updateAvailable && now.version === before) {
        declined = now.latest;
        persist();
        statusCache.value = withLatest(now, now.latest);
      }
      job.version = now.version;
      job.changed = !!before && before !== now.version;
      settle('done');
    }
    else if (okay) settle('error', 'Claude Code est installé mais introuvable : redémarrez l’IDE puis vérifiez à nouveau.');
    else settle('error', `L’opération a échoué${job.log.length ? ` : ${job.log[job.log.length - 1]}` : ''}. Vous pouvez la lancer à la main : ${INSTALL_HINT}`);
  });
  return publicInstall(job);
}
function installState(id) { return installJob && (!id || installJob.id === id) ? publicInstall(installJob) : { state: 'none' }; }
function cancelInstall() {
  if (installJob && installJob.state === 'running') installJob.cancel();
  return { state: 'cancelled' };
}

// --- Status -----------------------------------------------------------------

// The version `claude update` declined to install (see startInstall).
let declined = '';
function withLatest(state, latest) {
  return { ...state, latest, updateAvailable: !!(state.version && latest && latest !== declined && compareVersions(latest, state.version) > 0) };
}

async function readStatus({ force = false } = {}) {
  const bin = findBinary();
  const latest = await latestVersion({ force });
  if (!bin) return { installed: false, loggedIn: false, ready: false, reason: 'not_installed', installHint: INSTALL_HINT, latest, canAutoInstall: !!findWinget() };
  const [version, auth] = await Promise.all([run(bin, ['--version'], { timeout: 15000 }), run(bin, ['auth', 'status', '--json'], { timeout: 20000 })]);
  const current = (/\d+\.\d+\.\d+/.exec(version.stdout) || [''])[0];
  let data = {}, answered = false;
  try { data = JSON.parse(auth.stdout.slice(auth.stdout.indexOf('{'))); answered = typeof data.loggedIn === 'boolean'; } catch { /* not valid JSON: the fallback applies */ }
  const loggedIn = auth.code === 0 && data.loggedIn === true;
  const method = String(data.authMethod || '');
  const subscription = method === 'claude.ai';
  return withLatest({
    installed: true,
    path: bin,
    version: current,
    // Too slow, or replaced by an update just now: this says nothing about the account.
    unsure: !answered,
    canAutoInstall: !!findWinget() || !isWinget(bin),
    loggedIn,
    method,
    subscription,
    plan: data.subscriptionType ? String(data.subscriptionType) : '',
    billing: !loggedIn ? '' : subscription ? 'subscription' : 'api',
    account: data.email ? String(data.email) : '',
    // A Console login bills API credits: not the subscription this feature is for.
    ready: loggedIn && subscription,
    reason: !loggedIn ? 'not_logged_in' : !subscription ? 'api_billing' : 'ok',
  }, latest);
}

let statusCache = { at: 0, value: null, pending: null, next: null };
// The last sure answer, kept between two launches: the subscription is offered
// at once, while the program (slow on a cold start) is asked again.
let lastSure = null;
let unsureSince = 0;
function settleStatus(value, force) {
  const known = statusCache.value || (lastSure && lastSure.ready ? lastSure : null);
  // A slow answer, or a program being replaced by its own update, does not
  // disconnect a subscription that worked a moment ago.
  // An explicit check tells the truth about a program that was removed.
  if ((value.unsure || (!value.installed && !force)) && known && known.ready) {
    unsureSince = unsureSince || Date.now();
    if (Date.now() - unsureSince < UNSURE_GRACE_MS) return { ...known, path: value.path || known.path, assumed: true };
  } else unsureSince = 0;
  if (!value.unsure && value.reason !== 'error') {
    const { ready, installed, loggedIn, subscription, method, plan, billing, version, reason } = value;
    const next = { ready, installed, loggedIn, subscription, method, plan, billing, version, reason };
    if (JSON.stringify(next) !== JSON.stringify(lastSure)) { lastSure = next; persist(); }
  }
  return value;
}
function startRead(options = {}) {
  const pending = readStatus(options)
    .catch((error) => ({ installed: false, loggedIn: false, ready: false, reason: 'error', error: String(error.message || error) }))
    .then((result) => {
      const value = settleStatus(result, !!options.force);
      // An assumed state is checked again soon.
      statusCache.at = value.assumed ? Date.now() - STATUS_TTL_MS + 3000 : Date.now();
      statusCache.value = value;
      if (statusCache.pending === pending) statusCache.pending = null;
      return value;
    });
  statusCache.pending = pending;
  return pending;
}
function status({ force = false } = {}) {
  if (!force && statusCache.value && Date.now() - statusCache.at < STATUS_TTL_MS) return Promise.resolve(statusCache.value);
  if (!statusCache.pending) return startRead({ force });
  if (!force) return statusCache.pending;
  // The running read began before this request (before the end of an update or
  // of a sign-in): its answer may be the old one, so read once more after it.
  if (!statusCache.next) statusCache.next = statusCache.pending.then(() => { statusCache.next = null; return startRead({ force }); });
  return statusCache.next;
}
// Synchronous view for the settings and the model list; refreshed in the background.
function cachedStatus() {
  if (!statusCache.value || Date.now() - statusCache.at > STATUS_TTL_MS) status().catch(() => {});
  if (statusCache.value || !lastSure || !lastSure.ready) return statusCache.value;
  const bin = findBinary();
  return bin ? { ...lastSure, path: bin, latest: '', updateAvailable: false, assumed: true } : null;
}
// True while the interface should ask again: nothing is known for sure yet.
function checking() { return !statusCache.value || !!statusCache.value.assumed; }

// --- Sign-in ----------------------------------------------------------------
// `claude auth login` opens the user's browser on Anthropic's own page; the
// token stays in Claude Code's own store. Only the outcome is read here.

let login = null;
const LOGIN_HOST = /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/i;
function loginUrl(text) {
  const match = /https:\/\/[^\s"'<>\u001b]+/.exec(String(text || ''));
  if (!match) return '';
  try { const url = new URL(match[0].replace(/[).,]+$/, '')); return LOGIN_HOST.test(url.hostname) ? url.toString() : ''; } catch { return ''; }
}
function publicLogin(flow) {
  return flow ? { id: flow.id, state: flow.state, url: flow.url, error: flow.error, browser: flow.browser, opened: flow.opened, expiresAt: flow.startedAt + LOGIN_TTL_MS } : { state: 'none' };
}
// With the IDE browser chosen, Claude Code must not open the Windows one: it is
// pointed at a do-nothing program (it only has to exit with success).
function quietBrowser() {
  if (process.env.ZAALIS_QUIET_BROWSER) return process.env.ZAALIS_QUIET_BROWSER;
  const candidate = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'help.exe') : '/usr/bin/true';
  return isFile(candidate) ? candidate : '';
}
// The code Anthropic's page shows (and puts in its address) once the user agrees.
const CODE_RE = /^[A-Za-z0-9_-]{8,200}#[A-Za-z0-9_-]{8,200}$/;
function codeFromUrl(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol !== 'https:' || !LOGIN_HOST.test(url.hostname) || !/\/oauth\/code\/callback\/?$/.test(url.pathname)) return '';
    const code = url.searchParams.get('code'), state = url.searchParams.get('state');
    return code && state && CODE_RE.test(`${code}#${state}`) ? `${code}#${state}` : '';
  } catch { return ''; }
}
function startLogin({ browser = 'system', openUrl = null, findCode = null } = {}) {
  const bin = findBinary();
  if (!bin) throw fail(404, `Claude Code n’est pas installé sur ce PC. Installez-le (${INSTALL_HINT}) puis réessayez.`, 'not_installed');
  if (login && login.state === 'pending') return publicLogin(login);
  const quiet = browser === 'ide' ? quietBrowser() : '';
  const flow = { id: crypto.randomBytes(12).toString('hex'), state: 'pending', url: '', error: '', startedAt: Date.now(), browser: quiet ? 'ide' : 'system', opened: '' };
  login = flow;
  const env = cleanEnv();
  if (quiet) env.BROWSER = quiet;
  const child = track(launch(bin, ['auth', 'login', '--claudeai'], { env, cwd: workDir(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }));
  flow.child = child;
  let watcher = null;
  const settle = (state, error = '') => {
    if (flow.state !== 'pending') return;
    flow.state = state; flow.error = error; clearTimeout(timer); clearInterval(watcher); killTree(child);
  };
  flow.cancel = () => settle('cancelled');
  const timer = setTimeout(() => settle('error', 'La connexion a expiré. Relancez-la.'), LOGIN_TTL_MS);
  // The code goes straight from the browser tab to Claude Code, nowhere else.
  flow.submit = (code) => {
    const clean = String(code || '').trim();
    if (flow.state !== 'pending' || flow.submitted || !CODE_RE.test(clean)) return false;
    flow.submitted = true;
    try { child.stdin.write(clean + '\n'); return true; } catch { return false; }
  };
  const onData = (data) => {
    if (flow.state !== 'pending' || flow.url) return;
    flow.url = loginUrl(data);
    if (!flow.url || flow.browser !== 'ide' || typeof openUrl !== 'function') return;
    Promise.resolve(openUrl(flow.url)).then((where) => { flow.opened = where || 'ide'; }, () => { flow.opened = ''; });
    if (typeof findCode === 'function') {
      watcher = setInterval(() => { try { const code = findCode(); if (code) flow.submit(code); } catch { /* keep watching */ } }, 1000);
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.stdin.on('error', () => {});
  child.on('error', () => settle('error', 'Impossible de lancer Claude Code.'));
  child.on('close', async () => {
    if (flow.state !== 'pending') return;
    const now = await status({ force: true });
    if (now.ready) settle('connected');
    else if (now.loggedIn && !now.subscription) settle('error', 'Ce compte utilise la facturation API (Console), pas un abonnement Claude. Reconnectez-vous avec votre abonnement.');
    else settle('error', 'La connexion n’a pas abouti ou a été annulée.');
  });
  return publicLogin(flow);
}
function loginState(id) {
  return login && (!id || login.id === id) ? publicLogin(login) : { state: 'none' };
}
function submitLoginCode(id, code) {
  if (!login || login.state !== 'pending' || (id && login.id !== id)) throw fail(409, 'Aucune connexion en cours.', 'no_login');
  if (!login.submit(code)) throw fail(400, 'Code invalide : copiez-le en entier tel qu’affiché par Claude.', 'bad_code');
  return publicLogin(login);
}
function cancelLogin() {
  if (login && login.state === 'pending') login.cancel();
  return { state: 'cancelled' };
}

// Billing confirmed by the latest request: { billing: 'subscription'|'api', at }.
let lastUse = null;
function lastBilling() { return lastUse ? { ...lastUse } : null; }

// --- Quota ------------------------------------------------------------------
// Claude Code reports the subscription limits with every request
// (`rate_limit_event`): share used, reset time, status. The latest values are
// kept, and saved next to the other data so they survive a restart.
const QUOTA_TYPES = /^[a-z0-9_]{2,40}$/i;
let quota = {};
let stateFile = '';
function configure({ file } = {}) {
  stateFile = file || '';
  if (!stateFile) return;
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (saved && typeof saved.quota === 'object' && saved.quota) quota = saved.quota;
    if (saved && saved.lastUse && typeof saved.lastUse.at === 'number') lastUse = saved.lastUse;
    if (saved && saved.fallback && typeof saved.fallback.at === 'number') fallbackNote = saved.fallback;
    if (saved && saved.status && typeof saved.status.ready === 'boolean') lastSure = saved.status;
    if (saved && typeof saved.declined === 'string') declined = saved.declined;
    if (saved && saved.catalog && Array.isArray(saved.catalog.rows)) catalog = { owner: String(saved.catalog.owner || ''), rows: saved.catalog.rows.filter((row) => row && MODEL_RE.test(String(row.slug || ''))) };
  } catch { /* first start */ }
}
function persist() {
  if (!stateFile) return;
  try { fs.writeFileSync(stateFile, JSON.stringify({ quota, lastUse, fallback: fallbackNote, status: lastSure, declined, catalog })); } catch { /* read-only data folder: keep in memory */ }
}
function recordQuota(info) {
  if (!info || typeof info !== 'object' || !QUOTA_TYPES.test(String(info.rateLimitType || ''))) return;
  const utilization = typeof info.utilization === 'number' && info.utilization >= 0 ? Math.min(info.utilization, 1.5) : null;
  quota[info.rateLimitType] = {
    type: info.rateLimitType, utilization,
    resetsAt: typeof info.resetsAt === 'number' ? info.resetsAt : null,
    status: String(info.status || 'allowed').slice(0, 30), overage: !!info.isUsingOverage, at: Date.now(),
  };
  persist();
}
// The last time another model took over because of the limit (shown in Settings).
let fallbackNote = null;
function noteFallback(info) { fallbackNote = info && typeof info === 'object' ? { ...info } : null; persist(); }
function lastFallbackNote() { return fallbackNote ? { ...fallbackNote } : null; }
function quotaSnapshot() { return Object.values(quota).sort((a, b) => String(a.type).localeCompare(String(b.type))); }

// --- Prompt -----------------------------------------------------------------

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    if (!part) return '';
    if (part.type === 'text' || part.type === 'input_text') return String(part.text || '');
    if (part.type === 'image_url' || part.type === 'input_image') return '[image non transmise : ce moteur ne lit que le texte]';
    return '';
  }).filter(Boolean).join('\n');
}

function toolList(tools) {
  return (Array.isArray(tools) ? tools : []).map((tool) => {
    const fn = (tool && tool.function) || tool || {};
    return { name: String(fn.name || ''), description: String(fn.description || '').slice(0, 1500), parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} } };
  }).filter((tool) => /^[\w.:-]{1,128}$/.test(tool.name));
}

// Only abbreviate closed, flat JSON schemas that can be expressed exactly.
// Native providers still get the original schema. Keep complex constraints verbatim.
function toolSignature({ name, description, parameters: schema }) {
  if (schema.type !== 'object' || schema.additionalProperties !== false || !schema.properties
    || Object.keys(schema).some(key => !['type', 'properties', 'required', 'additionalProperties'].includes(key))) return '';
  const required = schema.required ?? [];
  if (!Array.isArray(required) || required.some(key => !Object.hasOwn(schema.properties, key))) return '';
  const fields = [];
  for (const [key, spec] of Object.entries(schema.properties)) {
    if (!/^\w+$/.test(key) || !spec || typeof spec !== 'object') return '';
    let type = spec.type;
    if (type === 'array' && Object.keys(spec).length === 2 && spec.items?.type === 'string'
      && Object.keys(spec.items).length === 1) type = 'string[]';
    else if (type === 'integer' && Object.keys(spec).length === 2 && Number.isSafeInteger(spec.minimum)) type += '>=' + spec.minimum;
    else if (!['string', 'integer', 'number', 'boolean', 'object'].includes(type) || Object.keys(spec).length !== 1) return '';
    fields.push(key + (required.includes(key) ? ':' : '?:') + type);
  }
  return JSON.stringify({ name, description, signature: '{' + fields.join(',') + '}' });
}

function toolProtocol(tools) {
  const signatures = tools.map(toolSignature);
  const legend = 'Signature fermée : ? = facultatif, [] = tableau. Appels en JSON.';
  const full = tools.map(tool => JSON.stringify(tool));
  const compact = full.map((line, i) => signatures[i] || line);
  const useShort = compact.join('').length + legend.length < full.join('').length;
  return [
    '<protocole_outils>',
    'Tu peux appeler des outils. Pour en appeler un, écris exactement un bloc :',
    '<tool_call>{"name":"nom_de_l_outil","arguments":{...}}</tool_call>',
    'Le contenu du bloc est un JSON valide (arguments = objet conforme au schéma de l’outil). Tu peux écrire plusieurs blocs à la suite, puis ARRÊTE-TOI : les résultats te seront renvoyés dans la conversation. N’invente jamais un résultat, n’écris jamais de bloc « Résultat ». Quand aucun outil n’est nécessaire, réponds normalement, sans bloc.',
    'Outils disponibles (JSON) :',
    ...(useShort ? [legend, ...compact] : full),
    '</protocole_outils>',
  ].join('\n');
}

function parsedArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { const value = JSON.parse(String(raw || '{}')); return value && typeof value === 'object' ? value : {}; } catch { return {}; }
}

// Schemas the model asked for with tool_describe are already in the conversation.
// Listing them again would change the start of the request, and the provider's
// prompt cache only serves an unchanged start.
function describedTools(messages) {
  const asked = new Map(), found = new Set();
  for (const message of messages) {
    if (message?.role === 'assistant') {
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        if (call.function?.name === 'tool_describe') asked.set(call.id, parsedArguments(call.function.arguments).name);
      }
    } else if (message?.role === 'tool' && asked.has(message.tool_call_id)) {
      if (/^(?:\[T\d+\] )?\{"status":"ok"/.test(textOf(message.content))) found.add(asked.get(message.tool_call_id));
    }
  }
  return found;
}

// The request in three parts, from the most to the least stable:
//   system — instructions and tools, the same for a whole session;
//   rounds — one text per model round. A round that was sent never changes, so
//            the next request is the same text plus one more round;
//   tail   — the closing line, after the last round.
function promptParts(body = {}) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = messages.filter((m) => m && (m.role === 'system' || m.role === 'developer')).map((m) => textOf(m.content)).filter(Boolean).join('\n\n');
  const described = describedTools(messages);
  // The text prefix must be byte-stable even if a registry enumerates tools
  // differently after a reconnect. Never reorder messages or tool calls.
  const tools = toolList(body.tools).filter((tool) => !described.has(tool.name)).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const names = new Map();
  const rounds = [];
  let turns = [];
  const flush = () => { if (turns.length) rounds.push(turns.join('\n\n')); turns = []; };
  for (const message of messages) {
    if (!message) continue;
    if (message.role === 'user') turns.push(`[Utilisateur]\n${textOf(message.content)}`);
    else if (message.role === 'assistant') {
      flush();
      let block = textOf(message.content);
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        const fn = call.function || {};
        if (call.id) names.set(call.id, fn.name);
        block += `\n<tool_call>${JSON.stringify({ name: fn.name, arguments: parsedArguments(fn.arguments) })}</tool_call>`;
      }
      turns.push(`[Assistant]\n${block.trim()}`);
    } else if (message.role === 'tool') {
      const name = names.get(message.tool_call_id);
      turns.push(`[Résultat de l’outil${name ? ' ' + name : ''}]\n${textOf(message.content)}`);
    }
  }
  flush();
  return {
    system: [system && `<instructions_systeme>\n${system}\n</instructions_systeme>`, tools.length ? toolProtocol(tools) : ''].filter(Boolean).join('\n\n'),
    rounds: rounds.map((text, index) => (index ? '\n\n' : '<conversation>\n') + text),
    tail: `${rounds.length ? '' : '<conversation>\n'}\n</conversation>\n\n${NEXT_ANSWER}`,
  };
}

// The same request as a single text, for programs that take nothing else.
function buildPrompt(body = {}) {
  const { system, rounds, tail } = promptParts(body);
  return (system ? system + '\n\n' : '') + rounds.join('') + tail;
}

// One content block per round, with a cache marker on the last one. Claude Code
// puts its own marker after the closing line, which moves at every round: alone,
// it makes the provider store the whole conversation again each time and never
// read it back.
let cacheTtl = '1h';
function promptContent({ rounds, tail }, ttl) {
  const content = rounds.map((text) => ({ type: 'text', text }));
  if (ttl && content.length) content[content.length - 1].cache_control = { type: 'ephemeral', ttl };
  return [...content, { type: 'text', text: `${tail}\n${OWN_FOLDER}` }];
}

// --- Tool calls in the answer -----------------------------------------------

const OPEN = '<tool_call>';
const CLOSE = '</tool_call>';
function partialSuffix(text, tag) {
  for (let size = Math.min(tag.length - 1, text.length); size > 0; size -= 1) if (text.endsWith(tag.slice(0, size))) return size;
  return 0;
}

class ToolCallParser {
  constructor() { this.buffer = ''; this.inCall = false; this.calls = []; }

  // Text safe to show now; a block (or the start of one) is held back.
  push(chunk) {
    this.buffer += chunk;
    let out = '';
    for (;;) {
      if (!this.inCall) {
        const at = this.buffer.indexOf(OPEN);
        if (at >= 0) { out += this.buffer.slice(0, at); this.buffer = this.buffer.slice(at + OPEN.length); this.inCall = true; continue; }
        const keep = partialSuffix(this.buffer, OPEN);
        out += this.buffer.slice(0, this.buffer.length - keep);
        this.buffer = this.buffer.slice(this.buffer.length - keep);
        return out;
      }
      const end = this.buffer.indexOf(CLOSE);
      if (end < 0) return out;
      this.add(this.buffer.slice(0, end));
      this.buffer = this.buffer.slice(end + CLOSE.length);
      this.inCall = false;
    }
  }

  // The answer ended: an unfinished block is used if it is valid, else shown as text.
  finish() {
    let out = '';
    if (this.inCall) { if (!this.add(this.buffer)) out = OPEN + this.buffer; } else out = this.buffer;
    this.buffer = ''; this.inCall = false;
    return out;
  }

  // A call made with the model's native syntax instead of the text protocol.
  // Arguments cut by the length limit are not a call: running it would guess.
  native(name, raw) {
    try { return this.add(JSON.stringify({ name, arguments: JSON.parse(raw || '{}') })); } catch { return false; }
  }

  add(raw) {
    const text = String(raw).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    let data;
    try { data = JSON.parse(text); } catch { return false; }
    if (!data || typeof data.name !== 'string' || !/^[\w.:-]{1,128}$/.test(data.name)) return false;
    this.calls.push({ id: `call_${crypto.randomBytes(9).toString('hex')}`, name: data.name, arguments: JSON.stringify(parsedArguments(data.arguments)) });
    return true;
  }
}

// --- Errors -----------------------------------------------------------------

function describeError(message, apiStatus) {
  const text = String(message || '');
  // Refused before anything was read or billed: see streamCompletion.
  if (/cache_control/i.test(text)) return fail(400, 'Le cache de contexte de Claude a refusé la requête.', 'cache_marker');
  // The core shortens the conversation and tries once more when it reads this.
  if (/prompt is too long|input is too long|context window|maximum context length|request.{0,20}too large/i.test(text) || apiStatus === 413) return fail(400, 'La conversation est trop longue pour ce modèle (prompt is too long).', 'too_long');
  if (/credit balance/i.test(text)) return fail(402, 'Le compte Claude connecté n’a plus de crédit. Vérifiez votre forfait sur claude.ai ou reconnectez votre abonnement.', 'no_credit');
  if (/usage limit|rate.?limit|limit reached|too many requests/i.test(text) || apiStatus === 429) {
    // 402, not 429: the window lasts hours, so the core must not retry it in a loop.
    return fail(402, 'La limite d’usage de votre abonnement Claude est atteinte. Elle se renouvelle automatiquement : réessayez plus tard.', 'rate_limited');
  }
  if (/not logged in|please run .*login|invalid api key|authentication|oauth|401/i.test(text) || apiStatus === 401) return fail(401, 'Claude Code n’est plus connecté. Reconnectez votre abonnement dans Paramètres › Clés et abonnements.', 'not_logged_in');
  if (/overloaded/i.test(text) || apiStatus === 529 || apiStatus === 503) return fail(503, 'Claude est momentanément surchargé. Réessayez dans un instant.', 'overloaded');
  if (/model/i.test(text) && /(not found|not available|unknown|invalid)/i.test(text)) return fail(400, `Ce modèle n’est pas disponible avec votre abonnement (${text.slice(0, 160)}).`, 'bad_model');
  return fail(502, `Claude Code a échoué : ${text.slice(0, 300) || 'erreur inconnue'}`, 'cli_failed');
}

// --- Completion ---------------------------------------------------------------

let running = 0;
const waiting = [];
function acquire(signal) {
  if (running < MAX_PARALLEL) { running += 1; return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    const entry = { resolve: () => { running += 1; resolve(); } };
    waiting.push(entry);
    if (signal) signal.addEventListener('abort', () => { const at = waiting.indexOf(entry); if (at >= 0) { waiting.splice(at, 1); reject(fail(499, 'Requête annulée.', 'aborted')); } }, { once: true });
  });
}
function release() {
  running -= 1;
  const next = waiting.shift();
  if (next) next.resolve();
}

function chunk(id, model, delta, finish, usage) {
  return { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finish || null }], ...(usage ? { usage } : {}) };
}

// Yields OpenAI chat.completion.chunk objects.
// The program replaces its own file when it updates itself: for a second or two
// it cannot be started. The request waits for it instead of failing.
async function* streamCompletion(body, options = {}) {
  const refused = new Set();
  for (let attempt = 0, opened = false; ;) {
    const ttl = cacheTtl;
    let position = 0;
    try {
      for await (const part of attemptCompletion(body, options, ttl)) {
        position += 1;
        // The opening chunk (role only) was already sent by the first attempt.
        if (!opened || position > 1) yield part;
        opened = true;
      }
      return;
    } catch (error) {
      // The marker must last as long as Claude Code's own, which depends on the
      // plan: try the other duration, then do without. Nothing was billed.
      if (error && error.code === 'cache_marker' && ttl && !(options.signal && options.signal.aborted)) {
        refused.add(ttl);
        cacheTtl = ['1h', '5m'].find((value) => !refused.has(value)) || '';
        continue;
      }
      if (!error || error.code !== 'spawn_failed' || attempt >= SPAWN_RETRIES || (options.signal && options.signal.aborted)) throw error;
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
  }
}
async function* attemptCompletion(body, { signal } = {}, ttl = '') {
  const model = String(body.model || '').trim();
  if (!MODEL_RE.test(model)) throw fail(400, 'Modèle Claude invalide.', 'bad_model');
  const parts = promptParts(body);
  const input = JSON.stringify({ type: 'user', message: { role: 'user', content: promptContent(parts, ttl) } }) + '\n';
  if (Buffer.byteLength(input) + Buffer.byteLength(parts.system) > MAX_PROMPT_BYTES) throw fail(413, 'La conversation est trop longue pour ce moteur : compactez-la ou démarrez-en une nouvelle.', 'too_long');
  let state = cachedStatus();
  if (!state || !state.ready) state = await status({ force: true });
  const bin = isFile(state.path) ? state.path : findBinary();
  if (!state.installed) throw fail(503, `Claude Code n’est pas installé sur ce PC (${INSTALL_HINT}).`, 'not_installed');
  if (!state.loggedIn) throw fail(401, 'Claude Code n’est pas connecté : connectez votre abonnement dans Paramètres › Clés et abonnements.', 'not_logged_in');
  if (!state.subscription) throw fail(403, 'Claude Code est connecté avec la facturation API (Console), pas avec un abonnement.', 'api_billing');

  const effort = String(body.reasoning_effort || '').toLowerCase();
  // One model call per request: left alone, the program answers a native tool
  // call itself and sends the whole conversation again, up to a dozen times.
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--max-turns', '1', '--tools', '', '--strict-mcp-config',
    '--no-session-persistence', '--setting-sources', '', '--disable-slash-commands', '--model', claudeCodeModel(model), ...(EFFORTS.has(effort) ? ['--effort', effort] : [])];

  await acquire(signal);
  const id = `chatcmpl-${crypto.randomBytes(8).toString('hex')}`;
  const parser = new ToolCallParser();
  const queue = [];
  const native = new Map();
  let systemFile = '', wake = null, child = null, idle = null, total = null, sawDelta = false, result = null, assistantText = '', stderr = '';
  const push = (item) => { queue.push(item); if (wake) { wake(); wake = null; } };
  const arm = () => { clearTimeout(idle); idle = setTimeout(() => { killTree(child); push({ error: fail(504, 'Claude Code ne répond plus (aucune activité depuis 3 minutes).', 'idle') }); }, IDLE_MS); };
  try {
    if (signal && signal.aborted) throw fail(499, 'Requête annulée.', 'aborted');
    if (!bin) throw fail(503, 'Claude Code est introuvable (mise à jour en cours ?). Réessayez dans un instant.', 'spawn_failed');
    // A file, because Windows limits a command line to 32,767 characters.
    systemFile = path.join(workDir(), `${id}.txt`);
    fs.writeFileSync(systemFile, [SYSTEM_STUB, parts.system].filter(Boolean).join('\n\n'), { mode: 0o600 });
    args.push('--system-prompt-file', systemFile);
    try { child = track(launch(bin, args, { env: cleanEnv(), cwd: workDir(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })); }
    catch { throw fail(503, 'Impossible de lancer Claude Code.', 'spawn_failed'); }
    total = setTimeout(() => { killTree(child); push({ error: fail(504, 'Claude Code a dépassé le temps maximal de 15 minutes.', 'timeout') }); }, TOTAL_MS);
    if (signal) signal.addEventListener('abort', () => killTree(child), { once: true });
    arm();
    let pending = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data) => {
      if (!total) return;
      arm();
      pending += data;
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (!line) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.type === 'stream_event' && event.event && event.event.type === 'content_block_start' && event.event.content_block?.type === 'tool_use') {
          native.set(event.event.index, { name: event.event.content_block.name, json: '' });
        } else if (event.type === 'stream_event' && event.event && event.event.type === 'content_block_delta') {
          const delta = event.event.delta || {};
          if (delta.type === 'input_json_delta' && native.has(event.event.index)) native.get(event.event.index).json += delta.partial_json || '';
          if (delta.type === 'text_delta' && delta.text) { sawDelta = true; push({ text: delta.text }); }
          else if (delta.type === 'thinking_delta' && delta.thinking) push({ reasoning: delta.thinking });
        } else if (event.type === 'assistant' && event.message && Array.isArray(event.message.content)) {
          assistantText = event.message.content.filter((part) => part && part.type === 'text').map((part) => part.text).join('');
        } else if (event.type === 'system' && event.subtype === 'init') {
          // What Claude Code really authenticates with: "none" is the signed-in
          // subscription; anything else is an API key (billed per use).
          const source = String(event.apiKeySource || '');
          if (source) {
            const billing = source === 'none' || source === 'oauth' ? 'subscription' : 'api';
            lastUse = { billing, at: Date.now() }; persist();
            if (billing === 'api') { killTree(child); push({ error: fail(402, 'Cette requête allait être facturée à l’API (clé API) et non à votre abonnement Claude : elle a été refusée. Retirez la clé API de Claude Code puis reconnectez-vous avec votre abonnement.', 'api_billing') }); }
          }
        } else if (event.type === 'rate_limit_event') {
          recordQuota(event.rate_limit_info);
        } else if (event.type === 'result') result = event;
      }
    });
    child.stderr.on('data', (data) => { stderr = (stderr + data).slice(-4000); });
    child.stdin.on('error', () => {});
    child.on('error', () => push({ error: fail(503, 'Impossible de lancer Claude Code.', 'spawn_failed') }));
    child.on('close', (code) => push({ end: true, code }));
    child.stdin.end(input);

    yield chunk(id, model, { role: 'assistant', content: '' });
    let closed = null;
    while (!closed) {
      if (!queue.length) await new Promise((resolve) => { wake = resolve; });
      const item = queue.shift();
      if (item.error) throw item.error;
      if (item.end) { closed = item; break; }
      if (item.reasoning) yield chunk(id, model, { reasoning_content: item.reasoning });
      if (item.text) { const shown = parser.push(item.text); if (shown) yield chunk(id, model, { content: shown }); }
    }
    if (signal && signal.aborted) throw fail(499, 'Requête annulée.', 'aborted');
    const stopped = result && result.subtype === 'error_max_turns';
    if (result && result.is_error && !stopped) throw describeError(result.result || result.error, result.api_error_status);
    if (!result && closed.code !== 0) throw describeError(stderr || `code ${closed.code}`);
    // Some versions send the full message only: nothing was streamed yet.
    if (!sawDelta) { const whole = assistantText || (result && !result.is_error ? String(result.result || '') : ''); if (whole) { const shown = parser.push(whole); if (shown) yield chunk(id, model, { content: shown }); } }
    const rest = parser.finish();
    if (rest) yield chunk(id, model, { content: rest });
    for (const call of native.values()) parser.native(call.name, call.json);
    if (parser.calls.length) {
      yield chunk(id, model, { tool_calls: parser.calls.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) });
    }
    const usage = (result && result.usage) || {};
    const prompt_tokens = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
    const completion_tokens = usage.output_tokens || 0;
    const length = result && result.stop_reason === 'max_tokens';
    yield chunk(id, model, {}, parser.calls.length ? 'tool_calls' : length ? 'length' : 'stop', {
      prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens,
      prompt_tokens_details: { cached_tokens: usage.cache_read_input_tokens || 0 },
    });
  } finally {
    clearTimeout(idle); clearTimeout(total); total = null;
    killTree(child);
    if (systemFile) try { fs.rmSync(systemFile, { force: true }); } catch { /* still open: the system cleans its temporary folder */ }
    release();
  }
}

// The same answer as one chat.completion object (stream: false).
async function collect(body, options, stream = streamCompletion) {
  let model = String(body.model || ''), content = '', reasoning = '', usage = null, finish = 'stop';
  const calls = [];
  for await (const part of stream(body, options)) {
    const choice = part.choices[0];
    if (choice.delta.content) content += choice.delta.content;
    if (choice.delta.reasoning_content) reasoning += choice.delta.reasoning_content;
    for (const call of choice.delta.tool_calls || []) calls.push({ id: call.id, type: 'function', function: call.function });
    if (choice.finish_reason) finish = choice.finish_reason;
    if (part.usage) usage = part.usage;
  }
  return { id: `chatcmpl-${crypto.randomBytes(8).toString('hex')}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message: { role: 'assistant', content: content || null, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finish }],
    usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } };
}

// --- Diagnostic ---------------------------------------------------------------
// One click: is the program there, current, signed in with the subscription,
// does a tiny request answer, which billing was used, how much quota is left.
async function diagnose({ model = 'haiku' } = {}) {
  const started = Date.now();
  const steps = [];
  const add = (id, state, extra = {}) => steps.push({ id, state, ...extra });
  const info = await status({ force: true });
  if (!info.installed) { add('program', 'fail'); return { ok: false, steps, ms: Date.now() - started }; }
  add('program', 'ok', { version: info.version });
  add('version', info.updateAvailable ? 'warn' : 'ok', { current: info.version, latest: info.latest });
  add('login', info.ready ? 'ok' : 'fail', { plan: info.plan, reason: info.reason });
  if (!info.ready) return { ok: false, steps, ms: Date.now() - started };
  const sent = Date.now();
  let first = 0, answer = '', failure = null;
  try {
    for await (const part of streamCompletion({ model, stream: true, messages: [{ role: 'user', content: 'Réponds uniquement par : OK' }] })) {
      const delta = part.choices && part.choices[0] && part.choices[0].delta;
      if (delta && delta.content) { if (!first) first = Date.now() - sent; answer += delta.content; }
    }
  } catch (error) { failure = { code: error.code || 'failed', message: String(error.message || error).slice(0, 300) }; }
  if (failure) add('request', 'fail', { ...failure, ms: Date.now() - sent });
  else add('request', answer.trim() ? 'ok' : 'warn', { ms: Date.now() - sent, firstMs: first, model });
  const used = lastBilling();
  const fresh = used && used.at >= sent - 1000;
  add('billing', failure && !fresh ? 'skip' : fresh && used.billing === 'subscription' ? 'ok' : fresh ? 'fail' : 'skip', { billing: fresh ? used.billing : '' });
  const limits = quotaSnapshot();
  const worst = limits.reduce((max, item) => Math.max(max, item.utilization || 0), 0);
  const blocked = limits.some((item) => /rejected|exceeded/i.test(item.status));
  add('quota', !limits.length ? 'skip' : blocked ? 'fail' : worst >= 0.8 || limits.some((item) => item.status !== 'allowed' || item.overage) ? 'warn' : 'ok', { limits });
  return { ok: steps.every((step) => step.state !== 'fail'), steps, ms: Date.now() - started };
}

module.exports = {
  modelCatalog, INSTALL_HINT, findBinary, cleanEnv, status, cachedStatus, checking, lastBilling, quotaSnapshot, noteFallback, lastFallbackNote, configure, diagnose, startLogin, loginState, cancelLogin, submitLoginCode, codeFromUrl, startInstall, installState, cancelInstall, compareVersions, killAll,
  buildPrompt, promptParts, promptContent, ToolCallParser, describeError, streamCompletion, collect, loginUrl, chunk,
};
