'use strict';

// The CLI's link with the local server: requests, session, start and sign-in.
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { brand, dim } = require('./terminal-text');

// ---------------------------------------------------------------------------
// Constants & paths
// ---------------------------------------------------------------------------
const HOST = '127.0.0.1';
const PORT = Number(process.env.ZAALIS_PORT) || 3000;
const BASE = `http://${HOST}:${PORT}`;

let VERSION = '0.0.0';
try { VERSION = require('../../package.json').version || VERSION; } catch { /* optional module */ }

const CFG_DIR = process.env.ZAALIS_CLI_CONFIG_DIR || path.join(os.homedir(), '.zaalis');
const SESSION_FILE = path.join(CFG_DIR, 'session.json');
// Per-project conversation snapshots (for /resume and `zaalis --continue`),
// one file per working directory, like Claude Code's per-project sessions.
const SESSIONS_DIR = path.join(CFG_DIR, 'sessions');

// When packaged, this CLI lives in {app}\bin\ while the other binaries
// (zaalis-server.exe, zaalis.exe) sit in {app}\ — i.e. the PARENT folder.
const APP_DIR = process.pkg ? path.dirname(process.execPath) : path.resolve(__dirname, '../..');

// Locate a sibling binary, looking in this folder then its parent (so the CLI
// in {app}\bin finds zaalis-server.exe / zaalis.exe in {app}). Returns the
// first existing path, or null.
function findBinary(name) {
  const candidates = [path.join(APP_DIR, name), path.join(APP_DIR, '..', name)];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch { /* try the next candidate */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// HTTP helper
// ---------------------------------------------------------------------------
// While set, every in-flight request is cancellable via this controller — used
// to let Esc abort the AI mid-answer.
const requests = { abort: null };

function request(method, pathname, { body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request(
      { host: HOST, port: PORT, method, path: pathname, signal: requests.abort ? requests.abort.signal : undefined, headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      } },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* not valid JSON: the fallback applies */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// Streaming variant of request() for the NDJSON agent endpoint (stream:true).
// Parses one JSON event per line and forwards live events to onEvent; the final
// `done` event's result (or an `error` event) becomes the resolved payload. If
// the server answers with a non-streamed body (older build, or an early JSON
// error such as 401/400), it transparently buffers + JSON-parses instead, so
// callers always get the same { status, json } shape.
function requestStream(method, pathname, { body, cookie, onEvent } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request(
      { host: HOST, port: PORT, method, path: pathname, signal: requests.abort ? requests.abort.signal : undefined, headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        Accept: 'application/x-ndjson',
      } },
      (res) => {
        const ct = String(res.headers['content-type'] || '');
        // Non-streamed answer (older server / early error): buffer + JSON parse.
        if (!/x-ndjson/i.test(ct)) {
          const chunks = [];
          res.on('data', (d) => chunks.push(d));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf-8');
            let json = null;
            try { json = JSON.parse(text); } catch { /* not valid JSON: the fallback applies */ }
            resolve({ status: res.statusCode, headers: res.headers, json, streamed: false });
          });
          return;
        }
        let buffer = '';
        let result = null;
        let streamError = null;
        const handleLine = (line) => {
          const clean = line.trim();
          if (!clean) return;
          let event;
          try { event = JSON.parse(clean); } catch { return; }
          if (event.type === 'done') result = event.result || {};
          else if (event.type === 'error') streamError = event.error || 'Erreur agent.';
          else if (typeof onEvent === 'function') { try { onEvent(event); } catch { /* a listener must not break the others */ } }
        };
        res.setEncoding('utf-8');
        res.on('data', (chunk) => {
          buffer += chunk;
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() || '';
          for (const l of lines) handleLine(l);
        });
        res.on('aborted', () => reject(new Error('Flux interrompu avant la fin de la réponse.')));
        res.on('error', reject);
        res.on('end', () => {
          if (buffer) handleLine(buffer);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            json: streamError ? { error: streamError } : result,
            streamed: true,
          });
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Session persistence
// ---------------------------------------------------------------------------
function loadSession() {
  try { return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8')); } catch { return {}; }
}
function saveSession(s) {
  try { fs.mkdirSync(CFG_DIR, { recursive: true }); } catch { /* the write that follows reports the error */ }
  fs.writeFileSync(SESSION_FILE, JSON.stringify(s, null, 2));
}
const session = loadSession();
// session = { cookie, email, pseudo, model, submodel }

function authed(method, pathname, body) {
  return request(method, pathname, { body, cookie: session.cookie });
}

const SHARED_CONFIG_DEFAULTS = {
  ollamaUrl: 'http://127.0.0.1:11434',
  ollamaModel: 'qwen3:8b',
  ggufCtx: 16384,
  ggufVariant: '',
  ggufGpuLayers: ''
};
let sharedConfigCache = null;

function normalizeSharedRuntimeConfig(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = { ...SHARED_CONFIG_DEFAULTS };
  if ('ollamaUrl' in src) {
    const v = String(src.ollamaUrl || '').trim();
    out.ollamaUrl = v || SHARED_CONFIG_DEFAULTS.ollamaUrl;
  }
  if ('ollamaModel' in src) {
    const v = String(src.ollamaModel || '').trim();
    out.ollamaModel = v || SHARED_CONFIG_DEFAULTS.ollamaModel;
  }
  if ('ggufCtx' in src) {
    const n = parseInt(src.ggufCtx, 10);
    out.ggufCtx = Number.isFinite(n) ? Math.max(512, Math.min(131072, n)) : SHARED_CONFIG_DEFAULTS.ggufCtx;
  }
  if ('ggufVariant' in src) out.ggufVariant = String(src.ggufVariant || '').trim().toLowerCase();
  if ('ggufGpuLayers' in src) {
    const raw = src.ggufGpuLayers;
    out.ggufGpuLayers = (raw === '' || raw === undefined || raw === null)
      ? ''
      : Math.max(0, Math.min(999, parseInt(raw, 10) || 0));
  }
  return out;
}

async function getSharedRuntimeConfig() {
  if (sharedConfigCache) return sharedConfigCache;
  let config = normalizeSharedRuntimeConfig({});
  try {
    const r = await authed('GET', '/api/config');
    if (r.status === 200 && r.json && r.json.config) {
      config = normalizeSharedRuntimeConfig(r.json.config);
    }
  } catch { /* unavailable: the previous state is kept */ }
  sharedConfigCache = config;
  return config;
}

function configForCurrentModel(sharedConfig) {
  const config = normalizeSharedRuntimeConfig(sharedConfig);
  if ((session.model || '') === 'local' && session.submodel) {
    config.ollamaModel = session.submodel;
  }
  return config;
}

// ---------------------------------------------------------------------------
// Server bootstrap — start the local server if it isn't already up
// ---------------------------------------------------------------------------
async function ping() {
  try {
    // /api/auth/me is the only always-public health endpoint (returns 200 even
    // when logged out). /api/version sits behind the auth guard.
    const r = await request('GET', '/api/auth/me');
    return r.status === 200;
  } catch { return false; }
}

async function ensureServer({ quiet } = {}) {
  if (await ping()) return true;
  if (!quiet) process.stderr.write(dim('Démarrage du serveur zaalis…\n'));

  const serverExe = findBinary(process.platform === 'win32' ? 'zaalis-server.exe' : 'zaalis-server');
  let child;
  if (serverExe) {
    // Installed/packaged: launch the bundled server next to (or above) us.
    child = spawn(serverExe, [], { detached: true, windowsHide: true, stdio: 'ignore', cwd: path.dirname(serverExe) });
  } else {
    // Dev: run the Node source directly. (cwd must be a real folder, not the
    // pkg virtual snapshot — hence __dirname only matters when not packaged.)
    child = spawn(process.execPath, [path.join(__dirname, '..', 'app', 'server.js')], {
      detached: true, windowsHide: true, stdio: 'ignore', cwd: APP_DIR,
    });
  }
  child.unref();

  for (let i = 0; i < 60; i++) {            // up to ~15s
    await new Promise((r) => setTimeout(r, 250));
    if (await ping()) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
async function whoAmI() {
  const r = await authed('GET', '/api/auth/me');
  return r.json && r.json.authenticated ? r.json : null;
}

// The single readline interface used by the interactive REPL. Sub-prompts
// (model picker, login) reuse it — creating a second interface on the same TTY
// makes every keystroke echo twice ("44", "GGRROOKK").
let activeRL = null;

function prompt(question) {
  return new Promise((resolve) => {
    if (activeRL) { activeRL.question(question, resolve); return; }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (a) => { rl.close(); resolve(a); });
  });
}

async function login({ register } = {}) {
  const email = process.env.ZAALIS_EMAIL || (await prompt('Email : '));
  const password = process.env.ZAALIS_PASSWORD || (await prompt('Mot de passe : '));
  const route = register ? '/api/auth/register' : '/api/auth/login';
  const r = await request('POST', route, { body: { email, password } });
  if (r.status !== 200) {
    console.error(brand('✗ ') + (r.json && r.json.error ? r.json.error : `Échec (${r.status}).`));
    return false;
  }
  const setCookie = r.headers['set-cookie'];
  const cookie = Array.isArray(setCookie) ? setCookie.map((c) => c.split(';')[0]).join('; ') : '';
  Object.assign(session, { cookie, email: r.json.email, pseudo: (r.json.profile && r.json.profile.pseudo) || email.split('@')[0] });
  saveSession(session);
  return true;
}

async function ensureAuth() {
  if (session.cookie && (await whoAmI())) return true;
  // Try env credentials silently (useful for non-interactive / CI).
  if (process.env.ZAALIS_EMAIL && process.env.ZAALIS_PASSWORD) {
    if (await login()) return true;
  }
  if (!process.stdin.isTTY) {
    console.error(brand('✗ ') + 'Non authentifié. Lancez `zaalis login` (ou définissez ZAALIS_EMAIL / ZAALIS_PASSWORD).');
    return false;
  }
  console.log(dim('Connexion requise (compte zaalis).'));
  return login();
}

// ---------------------------------------------------------------------------
// Model pull with live progress (Ollama NDJSON stream -> progress bar)
// ---------------------------------------------------------------------------
function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1e9) return (n / 1e9).toFixed(1) + ' Go';
  if (n >= 1e6) return (n / 1e6).toFixed(0) + ' Mo';
  return (n / 1e3).toFixed(0) + ' Ko';
}
function progressBar(pct, width = 24) {
  const filled = Math.round((pct / 100) * width);
  return brand('█'.repeat(filled)) + dim('░'.repeat(Math.max(0, width - filled)));
}
function streamModelPull(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: HOST, port: PORT, method: 'GET', path: pathname,
        headers: session.cookie ? { Cookie: session.cookie } : {} },
      (res) => {
        let buffer = '';
        let lastError = null;
        let sawSuccess = false;
        const isTTY = !!process.stdout.isTTY;
        res.setEncoding('utf-8');
        const handleLine = (line) => {
          const clean = line.trim();
          if (!clean) return;
          let ev; try { ev = JSON.parse(clean); } catch { return; }
          if (ev.error) { lastError = String(ev.error); return; }
          const status = String(ev.status || '');
          if (/^success$/i.test(status)) sawSuccess = true;
          const total = Number(ev.total || 0), done = Number(ev.completed || 0);
          if (isTTY) {
            if (total > 0) {
              const pct = Math.min(100, Math.round((done / total) * 100));
              process.stdout.write(`\r\x1b[2K  ${progressBar(pct)} ${String(pct).padStart(3)}%  ${dim(fmtBytes(done) + ' / ' + fmtBytes(total))}`);
            } else if (status) {
              process.stdout.write(`\r\x1b[2K  ${dim(status)}`);
            }
          }
        };
        res.on('data', (chunk) => {
          buffer += chunk;
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() || '';
          for (const l of lines) handleLine(l);
        });
        res.on('aborted', () => reject(new Error('Flux interrompu avant la fin de la réponse.')));
        res.on('error', reject);
        res.on('end', () => {
          if (buffer) handleLine(buffer);
          if (isTTY) process.stdout.write('\r\x1b[2K');
          if (lastError) return resolve({ ok: false, error: lastError });
          if (res.statusCode !== 200) return resolve({ ok: false, error: `HTTP ${res.statusCode}` });
          resolve({ ok: true, success: sawSuccess });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

module.exports = { APP_DIR, BASE, SESSIONS_DIR, VERSION, authed, configForCurrentModel, ensureAuth, ensureServer, getSharedRuntimeConfig, login, prompt, request, requestStream, requests, saveSession, session, streamModelPull, whoAmI };
