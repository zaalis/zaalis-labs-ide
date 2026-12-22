// @ts-check
'use strict';

// Restricted access for zaalis browser and codestrale.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { APP_VERSION, DATA_DIR } = require('./environment');
const { loadUsers, safeEqual } = require('./accounts');

// ---------------------------------------------------------------------------
// BROWSER BRIDGE — restricted access for zaalis browser (same machine).
// A shared secret is written to the stable per-user folder (the same one
// DATA_DIR uses when packaged). zaalis browser reads it from disk and sends it
// in the x-zaalis-browser header. Loopback only (already enforced by the global
// middleware) and limited to chat — never files/exec/tunnel. Same trust model
// as the `secret` file: any local process of this user can read it, so this
// exposes nothing beyond what the local vault already allows.
// ---------------------------------------------------------------------------
function browserBridgeDir() {
  if (process.env.ZAALIS_DATA_DIR) return DATA_DIR;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'zaalis', 'server-data');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'zaalis', 'server-data');
  }
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'zaalis', 'server-data');
}
const BROWSER_SECRET_FILE = path.join(browserBridgeDir(), 'browser-secret');
let BROWSER_SECRET;
try {
  BROWSER_SECRET = fs.readFileSync(BROWSER_SECRET_FILE, 'utf-8').trim();
  if (!BROWSER_SECRET) throw new Error('empty');
} catch {
  BROWSER_SECRET = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(browserBridgeDir(), { recursive: true });
    fs.writeFileSync(BROWSER_SECRET_FILE, BROWSER_SECRET, { mode: 0o600 });
  } catch (error) { console.warn('Liaison locale non publiée : ' + error.message); }
}
// Last account seen driving the IDE itself (valid session cookie). The browser
// has no session of its own, so this is the most accurate answer to "whose
// account is this machine using right now".
let lastActiveUserId = '';
function browserUser(req) {
  const header = String(req.headers['x-zaalis-browser'] || '');
  if (!header || !safeEqual(header, BROWSER_SECRET)) return null;
  const users = loadUsers();
  if (!users.length) return null;
  const active = users.find((u) => u.id === lastActiveUserId);
  if (active) return active;
  // No IDE session seen yet: fall back to the most recently used real account.
  // Accounts with no API key and no recorded login (throwaway/test accounts)
  // rank last — binding the browser to one of those means every request comes
  // back "no API key configured" even though a configured account exists.
  return users.slice().sort((a, b) => {
    const ka = a.apiKeys && Object.keys(a.apiKeys).length ? 1 : 0;
    const kb = b.apiKeys && Object.keys(b.apiKeys).length ? 1 : 0;
    if (ka !== kb) return kb - ka;
    return String(b.lastLoginAt || b.createdAt || '').localeCompare(String(a.lastLoginAt || a.createdAt || ''));
  })[0];
}
// True for a local companion that knows a shared secret (the values only;
// which routes each one reaches is decided by the auth guard below).
function hasBridgeSecret(req) {
  const browser = String(req.headers['x-zaalis-browser'] || '');
  if (browser && safeEqual(browser, BROWSER_SECRET)) return true;
  const codestrale = String(req.headers[CODESTRALE_HEADER] || '');
  return !!codestrale && safeEqual(codestrale, CODESTRALE_SECRET);
}
// The browser only reaches chat, the local model lists (to fill its menus) and
// the local voice bricks — never files, exec or keys.
function browserAllowed(p) {
  return p === '/chat' || p === '/ollama-models' || p === '/gguf-models' ||
         p === '/stt' || p === '/tts' || p === '/voice-status' || p === '/voice-options';
}
// ---------------------------------------------------------------------------
// CODESTRALE BRIDGE — restricted access for the codestrale desktop app.
// ---------------------------------------------------------------------------
// codestrale is a separate Tauri app on the same machine: it syncs Git repos
// between the user's devices and delegates every AI turn to this IDE, so the
// account, the API keys and the Rust core all stay in one place.
//
// It cannot guess where we listen or how to authenticate, so on start-up we
// publish a descriptor — `codestrale-bridge.json` { secret, port, version, pid,
// updatedAt } — in the stable per-user folders codestrale looks into. It reads
// the secret from disk and sends it in the x-zaalis-codestrale header.
//
// Same trust model as `browser-secret`: any local process of this user can
// already read the vault, so this exposes nothing new. The reachable surface is
// deliberately narrow — agent turns, their decisions, their cancellation, and
// the two read-only descriptors. Never files, keys, exec or tunnel.
const CODESTRALE_BRIDGE_FILE = 'codestrale-bridge.json';
const CODESTRALE_HEADER = 'x-zaalis-codestrale';

// The stable per-user `zaalis` root, independent of any ZAALIS_DATA_DIR
// override: codestrale is a separate process and only ever looks here.
function zaalisRootDir() {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'zaalis');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'zaalis');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'zaalis');
}

// Every folder codestrale probes: the `zaalis` root, its `server-data`
// subfolder, and DATA_DIR — which adds nothing on a packaged install but is
// where an unpackaged run actually lives.
//
// ZAALIS_DATA_DIR means "this instance is self-contained" (resolveDataDir and
// browserBridgeDir already read it that way), so an isolated run must not
// overwrite the descriptor of the real install. codestrale probes that same
// variable first, so an override still pairs correctly.
function codestraleBridgeDirs() {
  if (process.env.ZAALIS_DATA_DIR) return [DATA_DIR];
  const root = zaalisRootDir();
  const seen = new Set();
  return [root, path.join(root, 'server-data'), DATA_DIR].filter((dir) => {
    const key = path.resolve(dir);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const CODESTRALE_SECRET_FILE = path.join(browserBridgeDir(), 'codestrale-secret');
let CODESTRALE_SECRET;
try {
  CODESTRALE_SECRET = fs.readFileSync(CODESTRALE_SECRET_FILE, 'utf-8').trim();
  if (!CODESTRALE_SECRET) throw new Error('empty');
} catch {
  CODESTRALE_SECRET = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(browserBridgeDir(), { recursive: true });
    fs.writeFileSync(CODESTRALE_SECRET_FILE, CODESTRALE_SECRET, { mode: 0o600 });
  } catch (error) { console.warn('Liaison locale non publiée : ' + error.message); }
}

// Announce where we listen and how to talk to us. Called once the port is
// actually bound, so the descriptor never advertises a port we failed to take.
function publishCodestraleBridge(port) {
  const payload = JSON.stringify({
    secret: CODESTRALE_SECRET,
    port,
    version: APP_VERSION,
    pid: process.pid,
    updatedAt: new Date().toISOString(),
  }, null, 2);
  for (const dir of codestraleBridgeDirs()) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, CODESTRALE_BRIDGE_FILE), payload, { mode: 0o600 });
    } catch (error) { console.warn('Liaison locale non publiée : ' + error.message); }
  }
}

// Remove the descriptor on a clean exit so codestrale says "IDE fermé" instead
// of trying a port nobody listens on. A crash leaves the file behind, which is
// harmless: the connection simply fails and codestrale reports the same thing.
function unpublishCodestraleBridge() {
  for (const dir of codestraleBridgeDirs()) {
    try { fs.unlinkSync(path.join(dir, CODESTRALE_BRIDGE_FILE)); } catch { /* already gone: nothing left to undo */ }
  }
}

// codestrale has no session of its own: like the browser bridge, it acts as the
// account currently driving the IDE.
function codestraleUser(req) {
  const header = String(req.headers[CODESTRALE_HEADER] || '');
  if (!header || !safeEqual(header, CODESTRALE_SECRET)) return null;
  const users = loadUsers();
  if (!users.length) return null;
  const active = users.find((u) => u.id === lastActiveUserId);
  if (active) return active;
  return users.slice().sort((a, b) => {
    const ka = a.apiKeys && Object.keys(a.apiKeys).length ? 1 : 0;
    const kb = b.apiKeys && Object.keys(b.apiKeys).length ? 1 : 0;
    if (ka !== kb) return kb - ka;
    return String(b.lastLoginAt || b.createdAt || '').localeCompare(String(a.lastLoginAt || a.createdAt || ''));
  })[0];
}

// An agent turn, the decisions it asks for, its cancellation, and the two
// descriptors — nothing else. The Rust core's own status stays out: /ping
// already reports it, so there is no reason to widen the surface.
// `/agent-runs/<session>/cancel` is matched on shape, not on a fixed id.
function codestraleAllowed(p) {
  return p === '/codestrale/ping' || p === '/codestrale/models' ||
         p === '/agent-chat' || p === '/rust-core/decision' ||
         /^\/agent-runs\/[^/]+\/cancel$/.test(p);
}

module.exports = {
  BROWSER_SECRET_FILE, browserAllowed, browserUser, codestraleAllowed, codestraleUser, hasBridgeSecret, publishCodestraleBridge,
  unpublishCodestraleBridge,
  get lastActiveUserId() { return lastActiveUserId; },
  set lastActiveUserId(value) { lastActiveUserId = value; },
};
