// @ts-check
'use strict';

// The install secret signs the sessions and derives the vault key. On Windows
// it is stored encrypted by DPAPI for the current account, so a copy of the
// data folder is not enough to read the API keys. Its value never changes:
// existing keys, sessions and phone links stay valid through the migration.
//
// A folder chosen with ZAALIS_DATA_DIR is self-contained (tests, portable
// copies): tying it to one Windows account would break it, so it keeps the
// plain file unless ZAALIS_PROTECT_SECRET=1.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const PREFIX = 'dpapi:v1:';
const UNREADABLE = 3;

function dpapi(action, input) {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // The value goes through stdin, never through the command line.
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); try { $r=[Security.Cryptography.ProtectedData]::${action}($b,$null,'CurrentUser') } catch { exit ${UNREADABLE} }; [Console]::Out.Write([Convert]::ToBase64String($r))`;
  const result = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { input: input.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 20000 });
  const output = String(result.stdout || '').trim();
  if (result.error || result.status !== 0 || !output) {
    throw Object.assign(new Error('DPAPI indisponible : ' + (result.error?.message || String(result.stderr || '').trim().slice(0, 300) || 'code ' + result.status)), { unreadable: result.status === UNREADABLE });
  }
  return Buffer.from(output, 'base64');
}
const windowsProtector = { protect: (plain) => dpapi('Protect', plain), unprotect: (blob) => dpapi('Unprotect', blob) };

function defaultProtector(env = process.env, platform = process.platform) {
  if (platform !== 'win32' || env.ZAALIS_PROTECT_SECRET === '0') return null;
  return env.ZAALIS_DATA_DIR && env.ZAALIS_PROTECT_SECRET !== '1' ? null : windowsProtector;
}

function replaceFile(file, content) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, content, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function store(file, secret, protector, report) {
  if (protector) {
    try {
      const blob = protector.protect(Buffer.from(secret, 'utf8'));
      // Read it back before the readable copy disappears.
      if (protector.unprotect(blob).toString('utf8') !== secret) throw new Error('relecture différente');
      replaceFile(file, PREFIX + blob.toString('base64'));
      return;
    } catch (error) { report('secret_not_protected', `Le secret local reste non chiffré : ${error.message}`); }
  }
  replaceFile(file, secret);
}

function loadInstallSecret(file, { protector = defaultProtector(), report = (_code, _message) => {} } = {}) {
  let stored = null;
  // Only a missing file means a first launch. Any other failure must stop
  // here: a new secret would make every stored key unreadable.
  try { stored = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (stored && stored.startsWith(PREFIX)) {
    const blob = Buffer.from(stored.slice(PREFIX.length), 'base64');
    try { return windowsOr(protector).unprotect(blob).toString('utf8'); }
    catch (error) {
      if (!error.unreadable) throw new Error(`Secret local illisible pour le moment, rien n’a été modifié. ${error.message}`);
      // Another Windows account or a reset Windows password: DPAPI will never
      // give it back. Keep the file aside and start again without the keys.
      const aside = `${file}.illisible-${Date.now()}`;
      fs.renameSync(file, aside);
      report('secret_unreadable', `Le coffre ne peut plus être déchiffré par ce compte Windows. Reconnectez-vous et ressaisissez vos clés API. Ancien fichier : ${aside}`);
      stored = null;
    }
  }
  if (stored) {
    if (protector) store(file, stored, protector, report);
    return stored;
  }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  store(file, secret, protector, report);
  return secret;
}
// A protected file stays readable even where protection of new files is off.
function windowsOr(protector) {
  if (protector) return protector;
  if (process.platform === 'win32') return windowsProtector;
  throw Object.assign(new Error('secret protégé par un autre système'), { unreadable: false });
}

module.exports = { loadInstallSecret, defaultProtector, PREFIX };
