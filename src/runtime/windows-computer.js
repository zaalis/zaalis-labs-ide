'use strict';

// Windows implementation of the shared computer contract.  All arguments are
// passed to PowerShell as base64 JSON, never interpolated into a shell command.
//
// IMPORTANT: this script runs under Windows PowerShell 5.1 (powershell.exe),
// not PowerShell 7.  Language features added in 7 -- `??`, `?.`, `? :` --
// are parse errors here, and PowerShell parses the *whole* script before
// running a single line, so one such token breaks every action, not just the
// one that contains it.  Keep this script to 5.1 syntax only.
const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { OVERLAY_SCRIPT } = require('./windows-overlay-script');
const { BRIDGE_SCRIPT } = require('./windows-bridge-script');

let overlayProcess = null;

// Overlay d'activité du contrôle de bureau : un cadre violet animé autour de
// chaque écran et la barre de contrôle, sans la brume des éditions macOS et
// Linux (ses halos formaient un cercle visible en haut à gauche).  C'est un
// processus WPF séparé et traversant (WS_EX_TRANSPARENT), donc il ne modifie
// jamais le chemin d'entrée réel utilisé par le pont de contrôle.
//
// Un rectangle en haut de l'écran dit « Échap pour arrêter le travail » : la
// touche Échap de l'utilisateur (jamais celle que l'IA envoie) appelle
// /api/automation/stop-bridge avec le secret tiré au lancement du serveur —
// jamais avec la session de l'utilisateur. Le pointeur est entouré de violet.
function startOverlay({ port, secret }) {
  if (overlayProcess && overlayProcess.exitCode == null) return { ok: true, pid: overlayProcess.pid };
  overlayProcess = spawn('powershell.exe', ['-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-Command', OVERLAY_SCRIPT], {
    stdio: 'ignore', windowsHide: true,
    env: { ...process.env, ZAALIS_OVERLAY_PORT: String(port), ZAALIS_OVERLAY_SECRET: String(secret), ZAALIS_OVERLAY_PARENT: String(process.pid) },
  });
  const started = overlayProcess, over = () => { if (overlayProcess === started) overlayProcess = null; };
  started.once('exit', over); started.once('error', over);
  return { ok: true, pid: overlayProcess.pid };
}

function stopOverlay() {
  if (overlayProcess && overlayProcess.exitCode == null) {
    try { overlayProcess.kill(); } catch { /* already stopped */ }
  }
  overlayProcess = null;
}


let bridgeFile = null;

// The bridge is longer than a Windows command line allows (32 767
// characters), so it runs from a file in the user's temp folder, named after
// its content: every run of the same version shares it and nothing piles up.
// UTF-8 with a BOM: without it PowerShell 5.1 reads the file in the ANSI code
// page and mangles every accent. The content is checked before each run and
// rewritten (atomically, for a second server running at the same time) if
// anything changed it.
function bridgeScriptFile() {
  const content = '\uFEFF' + BRIDGE_SCRIPT;
  if (!bridgeFile) {
    const hash = crypto.createHash('sha256').update(BRIDGE_SCRIPT).digest('hex').slice(0, 16);
    bridgeFile = path.join(os.tmpdir(), `zaalis-computer-${hash}.ps1`);
  }
  let current = null;
  try { current = fs.readFileSync(bridgeFile, 'utf8'); } catch { /* missing or unreadable: skipped */ }
  if (current !== content) {
    const partial = `${bridgeFile}.${process.pid}.tmp`;
    fs.writeFileSync(partial, content, 'utf8');
    fs.renameSync(partial, bridgeFile);
  }
  return bridgeFile;
}

// A batch or a held key legitimately takes longer than one gesture.
function timeoutFor(action) {
  const seconds = (step) => (step && ['wait', 'hold_key'].includes(step.action) ? Number(step.seconds) || 1 : 0);
  if (action && action.action === 'batch' && Array.isArray(action.actions)) {
    const total = action.actions.reduce((sum, step) => sum + seconds(step) * 1000 + 2500, 25000);
    return Math.min(85000, total);
  }
  return Math.min(85000, 25000 + seconds(action) * 1000);
}

function call(action, overlayConfig, { signal } = {}) {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: 'unsupported-platform' });
  if (action && action.action === 'overlay_start') return Promise.resolve(startOverlay(overlayConfig || {}));
  if (action && action.action === 'overlay_stop') { stopOverlay(); return Promise.resolve({ ok: true }); }
  const payload = Buffer.from(JSON.stringify(action || {}), 'utf8').toString('base64');
  let file;
  try { file = bridgeScriptFile(); } catch (error) { return Promise.resolve({ ok: false, error: `windows-computer-script: ${error.message}` }); }
  const timeout = timeoutFor(action), env = { ...process.env, ZAALIS_OVERLAY_PID: overlayProcess?.pid ? String(overlayProcess.pid) : '' };
  let long = '';
  // Windows refuses an environment variable over 32 767 characters.
  if (payload.length > 30000) {
    long = path.join(os.tmpdir(), `zaalis-computer-${crypto.randomBytes(8).toString('hex')}.txt`);
    try { fs.writeFileSync(long, payload, { mode: 0o600, flag: 'wx' }); } catch (error) { return Promise.resolve({ ok: false, error: `windows-computer-script: ${error.message}` }); }
    env.ZAALIS_COMPUTER_ACTION_FILE = long;
  } else env.ZAALIS_COMPUTER_ACTION = payload;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-File', file], {
      env, signal, timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
    }, (error, stdout, stderr) => {
      if (long) fs.rm(long, { force: true }, () => {});
      if (error && signal?.aborted) return resolve({ ok: false, error: 'stopped', interrupted: true });
      // A timeout kills PowerShell: say so, instead of the whole command line Node puts in its message.
      if (error && error.killed) return resolve({ ok: false, error: `timeout: the desktop did not answer within ${Math.round(timeout / 1000)} s; inspect again before retrying`, interrupted: true });
      if (error) return resolve({ ok: false, error: (stderr || error.message || 'windows-computer-failed').slice(0, 1000) });
      try { resolve(JSON.parse(String(stdout || '').trim())); }
      catch { resolve({ ok: false, error: 'windows-computer-invalid-response' }); }
    });
  });
}

// Même forme que `createLinuxComputerAction` : le serveur fournit son port et le
// secret d'arrêt une seule fois, et obtient un gestionnaire d'action utilisable
// tel quel par AutomationManager.
function createWindowsComputerAction({ port, secret }) {
  return function windowsComputerAction(action, options) { return call(action, { port, secret }, options); };
}

module.exports = { call, createWindowsComputerAction, timeoutFor, BRIDGE_SCRIPT, OVERLAY_SCRIPT };
