// @ts-check
'use strict';

// Vault, users and sessions.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { registerSecret } = require('../../agent/secrets-mask');
const { loadInstallSecret } = require('../../services/install-secret');

const { CHATS_DIR, SECRET_FILE, USERS_FILE, errorJournal } = require('./environment');

const COOKIE_NAME = 'zaalis_session';
// Persisted signing secret so sessions survive server restarts.
const SESSION_SECRET = loadInstallSecret(SECRET_FILE, { report: (code, message) => { console.error(message); errorJournal.record({ source: 'vault', code, message }); } });

// ---------------------------------------------------------------------------
// API key vault — keys are encrypted at rest (AES-256-GCM) with a key derived
// from the local install secret, stored per user and never sent back in clear.
// ---------------------------------------------------------------------------
const KEY_PROVIDERS = ['openai', 'anthropic', 'google', 'grok', 'mistral', 'moonshot'];
const VAULT_KEY = crypto.scryptSync(SESSION_SECRET, 'zaalis-api-key-vault', 32);
function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', VAULT_KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return iv.toString('base64') + '.' + enc.toString('base64') + '.' + cipher.getAuthTag().toString('base64');
}
function decryptSecret(blob) {
  try {
    const [iv, data, tag] = String(blob).split('.').map((s) => Buffer.from(s, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', VAULT_KEY, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch { return ''; }
}
// Decrypted keys for a user (used server-side only, never returned to a client).
function userApiKeys(user) {
  const out = {};
  for (const p of KEY_PROVIDERS) {
    const enc = user && user.apiKeys && user.apiKeys[p];
    // Toute clé déchiffrée est aussi enregistrée pour le masquage de sortie :
    // détenir la clé et savoir la masquer deviennent le même geste, donc un
    // fournisseur ajouté plus tard ne peut pas oublier la seconde moitié.
    if (enc) { const v = decryptSecret(enc); if (v) { registerSecret(`clé ${p}`, v); out[p] = v; } }
  }
  return out;
}
// Masked status, safe to send to the client: { set, last4 } per provider.
function apiKeysStatus(user) {
  const st = {};
  for (const p of KEY_PROVIDERS) {
    const enc = user && user.apiKeys && user.apiKeys[p];
    const v = enc ? decryptSecret(enc) : '';
    st[p] = { set: !!v, last4: v ? v.slice(-4) : '' };
  }
  return st;
}

// users.json is consulted on every authenticated request (currentUser), so it
// is cached in memory and re-read only when the file actually changed on disk.
let _usersCache = null;
let _usersMtimeMs = -1;
function loadUsers() {
  try {
    const st = fs.statSync(USERS_FILE);
    if (_usersCache && st.mtimeMs === _usersMtimeMs) return _usersCache;
    let raw = fs.readFileSync(USERS_FILE, 'utf-8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1); // tolerate a UTF-8 BOM
    const d = JSON.parse(raw);
    _usersCache = Array.isArray(d) ? d : [d];             // tolerate a single object
    _usersMtimeMs = st.mtimeMs;
    return _usersCache;
  } catch { return []; }
}
function saveUsers(users) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
  _usersCache = users;
  try { _usersMtimeMs = fs.statSync(USERS_FILE).mtimeMs; } catch { _usersMtimeMs = -1; }
}
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
// A password reset bumps the account's sessionEpoch: every cookie signed
// before it stops working. Epoch 0 keeps the historical signature.
function sessionSignature(userId, epoch = 0) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(Number(epoch) > 0 ? `${userId}:${Number(epoch)}` : userId).digest('hex');
}
function makeToken(userId, epoch = 0) {
  return userId + '.' + sessionSignature(userId, epoch);
}
function verifyToken(token, epochFor = (_id) => 0) {
  if (!token || !token.includes('.')) return null;
  const idx = token.lastIndexOf('.');
  const userId = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  return safeEqual(sig, sessionSignature(userId, epochFor(userId))) ? userId : null;
}
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > -1) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`);
}
function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}
function currentUser(req) {
  const users = loadUsers();
  const userId = verifyToken(parseCookies(req)[COOKIE_NAME], (id) => (users.find((u) => u.id === id) || {}).sessionEpoch || 0);
  if (!userId) return null;
  return users.find((u) => u.id === userId) || null;
}
function chatsFile(userId, kind) {
  // kind: 'chat' (single chat) or 'agents' (multi-agent). Kept in separate files.
  const k = kind === 'agents' ? 'agents' : 'chat';
  return path.join(CHATS_DIR, `${userId}__${k}.json`);
}
// ---------------------------------------------------------------------------
// AUTH API (public)
// ---------------------------------------------------------------------------
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const NAME_RE = /^\p{L}[\p{L}\p{M}' .-]{0,59}$/u;
const cleanName = (value) => String(value || '').normalize('NFC').replace(/\s+/g, ' ').trim();

module.exports = {
  EMAIL_RE, KEY_PROVIDERS, NAME_RE, SESSION_SECRET, apiKeysStatus, chatsFile, cleanName, clearSessionCookie, currentUser,
  decryptSecret, encryptSecret, hashPassword, loadUsers, makeToken, parseCookies, safeEqual, saveUsers, setSessionCookie,
  userApiKeys,
};
