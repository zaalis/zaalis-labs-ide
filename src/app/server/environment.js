// @ts-check
'use strict';

// Express app, port, data folder and version.

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const chatgptSubscription = require('../../accounts/chatgpt-subscription');
const platformRuntime = require('../../runtime/platform-runtime');
const { ErrorJournal } = require('../../services/error-journal');

const app = express();
const PORT = Number(process.env.ZAALIS_PORT || process.env.PORT) || 3000;
const TUNNEL_HEADER = 'x-zaalis-tunnel-origin';
const TUNNEL_ORIGIN_TOKEN = crypto.randomBytes(32).toString('base64url');

// Base directory for static assets and writable data.
// When packaged into an .exe (pkg), __dirname points inside the read-only
// snapshot, so we use the folder next to the executable instead.
const APP_DIR = process.pkg ? path.dirname(process.execPath) : path.resolve(__dirname, '../../..');
let APP_VERSION = '0.0.0';
try {
  APP_VERSION = require('../../../package.json').version || APP_VERSION;
} catch {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf-8'));
    APP_VERSION = pkg.version || APP_VERSION;
  } catch { /* not valid JSON: the fallback applies */ }
}
chatgptSubscription.setVersion(APP_VERSION);

// ---------------------------------------------------------------------------
// Local accounts + sessions (no external dependency)
// ---------------------------------------------------------------------------
// Accounts and per-user chats are stored as local files under server-data/.
// Passwords are hashed with scrypt; sessions are signed HttpOnly cookies.
// When packaged, the data lives in %LOCALAPPDATA%\zaalis\server-data — a
// stable per-user location that survives app updates and reinstalls
// (storing it next to the exe meant losing accounts/chats on every update).
function resolveDataDir() { return platformRuntime.dataDir(APP_DIR, !!process.pkg); }
const DATA_DIR = resolveDataDir();
const errorJournal = new ErrorJournal(DATA_DIR);
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const CHATS_DIR = path.join(DATA_DIR, 'chats');
const SECRET_FILE = path.join(DATA_DIR, 'secret');
// One-time migration: copy data from the old location (next to the exe)
// so existing accounts and chats are kept.
const LEGACY_DATA_DIR = path.join(APP_DIR, 'server-data');
if (!process.env.ZAALIS_DATA_DIR && path.resolve(DATA_DIR) !== path.resolve(LEGACY_DATA_DIR) &&
    !fs.existsSync(USERS_FILE) && fs.existsSync(path.join(LEGACY_DATA_DIR, 'users.json'))) {
  try { fs.cpSync(LEGACY_DATA_DIR, DATA_DIR, { recursive: true, force: false }); } catch (error) { console.error("Reprise des anciennes données impossible : " + error.message); }
}

fs.mkdirSync(CHATS_DIR, { recursive: true });

module.exports = {
  APP_DIR, APP_VERSION, CHATS_DIR, DATA_DIR, PORT, SECRET_FILE, TUNNEL_HEADER, TUNNEL_ORIGIN_TOKEN, USERS_FILE, app,
  errorJournal,
};
