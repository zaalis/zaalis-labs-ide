// @ts-check
'use strict';

// Assembles and starts the local server. Each file of ./server owns one
// domain. The order below is the order the routes are registered in: what is
// before session-guard answers without a session.

if (process.argv.includes('--export-json')) process.exit(require('./export-data').run(process.argv));

require('./server/environment');
require('./server/accounts');
require('./server/services');
require('./server/app-bridges');
require('./server/shared-config');
require('./server/web-tools');
require('./server/account-sessions');
require('./server/providers');
require('./server/connectors');
require('./server/http-guard');
require('./server/auth-routes');
require('./server/internal-routes');
require('./server/session-guard');
require('./server/profile-routes');
require('./server/memory-routes');
require('./server/vm-routes');
require('./server/mac-build-routes');
require('./server/terminal-routes');
require('./server/provider-routes');
require('./server/chatgpt-routes');
require('./server/subscription-routes');
require('./server/cli-subscription-routes');
require('./server/skills-routes');
require('./server/mcp-routes');
require('./server/connector-routes');
require('./server/voice-routes');
require('./server/conversation-routes');
require('./server/file-routes');
require('./server/web-routes');
require('./server/git-workspace-routes');
require('./server/model-catalog-routes');
require('./server/gguf-engine');
require('./server/diagnostic-routes');
require('./server/agent-tools');
require('./server/rust-core-routes');
require('./server/swarm-routes');
require('./server/agent-chat');
require('./server/remote-control');

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const claudeCode = require('../accounts/claude-code');
const antigravity = require('../accounts/antigravity-cli');
const platformRuntime = require('../runtime/platform-runtime');

const { APP_DIR, APP_VERSION, DATA_DIR, PORT, app, errorJournal } = require('./server/environment');
const { storage } = require('./server/accounts');
const { githubBrowserAuth, laboratory, macBuilds, messengers, taskService, terminalManager, vmManager } = require('./server/services');
// Read through the module: these processes start and stop while we run.
const gguf = require('./server/gguf-engine');
const remote = require('./server/remote-control');
const { publishCodestraleBridge, unpublishCodestraleBridge } = require('./server/app-bridges');

require('./update-routes').register(app, {
  appDir: APP_DIR, dataDir: DATA_DIR, version: APP_VERSION,
  stopEngine: () => { gguf.engineProc?.kill(); },
});
// Kill the tunnel when the server exits.
process.on('exit', () => { try { remote.cfProc?.kill(); } catch { /* already stopped */ } });

// Ferme totalement l'IDE : on tue le shell WebView (zaalis.exe) puis ce serveur.
// Utilise par le bouton "Fermer l'IDE" du modal de mise a jour, pour liberer les
// fichiers avant que l'utilisateur lance l'installateur manuellement.
app.post('/api/app/close', (req, res) => {
  res.json({ success: true });
  setTimeout(() => {
    try { gguf.engineProc?.kill(); } catch { /* already stopped */ }
    try {
      if (process.platform !== 'win32') { const pid = Number(process.env.ZAALIS_SHELL_PID); if (Number.isSafeInteger(pid) && pid > 1) process.kill(pid, 'SIGTERM'); }
      else spawn('taskkill', ['/f', '/im', 'zaalis.exe'], {
        detached: true, stdio: 'ignore', windowsHide: true
      }).unref();
    } catch { /* the shell is already closed */ }
    process.exit(0);
  }, 300);
});

// Don't leave the GGUF engine running after the server dies.
process.on('exit', () => { try { gguf.engineProc?.kill(); } catch { /* already stopped */ } });

// ---------------------------------------------------------------------------
// Auto-start Ollama in the background (only if it isn't already running).
// We never stop it on exit — if it was already up, we leave it untouched.
// ---------------------------------------------------------------------------
async function startOllamaIfNeeded() {
  if (process.platform !== 'win32') { try { await fetch('http://127.0.0.1:11434/api/tags'); } catch { platformRuntime.startPosixOllama(); } return; }
  try {
    await fetch('http://127.0.0.1:11434/api/tags');
    return; // already running -> do nothing
  } catch { /* not running: started below */ }
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe'),
    'ollama',
  ];
  // Prefer the standard install path; otherwise fall back to `ollama` on the
  // PATH (the 'error' handler below makes a missing binary harmless).
  const exe = candidates.find((p) => p !== 'ollama' && p && fs.existsSync(p)) || 'ollama';
  try {
    const child = spawn(exe, ['serve'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      // CREATE_NO_WINDOW (0x08000000) prevents any console window from
      // flashing when Ollama starts in the background.
      ...(process.platform === 'win32' ? { shell: false } : {})
    });
    // CRITICAL: listen for 'error' so Node doesn't crash on ENOENT / EACCES.
    child.on('error', () => { /* Ollama failed to start -> ignore */ });
    child.unref();
  } catch { /* Ollama not installed -> ignore */ }
}

// ---------------------------------------------------------------------------
// START
// ---------------------------------------------------------------------------
// Listen on the two loopback addresses only, so both http://localhost (::1 or
// 127.0.0.1) work and nothing on the network can even open a connection. The
// guard above stays as a second barrier.
// The desktop shell starts this server without a console: keep the reason of a
// crash (the process still stops, as before; the shell starts it again).
process.on('uncaughtExceptionMonitor', (error, origin) => {
  errorJournal.record({ source: 'server', code: 'crash', message: 'Le serveur zaalis s’est arrêté sur une erreur.', detail: `${origin}: ${(error && error.stack) || error}` });
});

const server = app.listen(PORT, '127.0.0.1', (error) => {
  if (error) {
    console.error(`Impossible d'ecouter sur le port ${PORT} : ${error.message}`);
    process.exit(1);
  }
  const address = server.address();
  // The bound port, not the requested one, is what codestrale must dial.
  const bound = (address && typeof address === 'object' && address.port) || PORT;
  // Best effort: a machine without IPv6 keeps the IPv4 listener.
  require('http').createServer(app).on('error', (ipv6Error) => {
    console.warn(`Adresse ::1 indisponible : ${ipv6Error.code || ipv6Error.message}`);
  }).listen(bound, '::1');
  console.log(`Server running on http://localhost:${bound} (local access only)`);
  publishCodestraleBridge(bound);
  startOllamaIfNeeded();
  claudeCode.status().catch(() => {}); // installed? signed in? known before the first request
  antigravity.status().catch(() => {});
  messengers.restore();
  taskService.start();
  macBuilds.resume();
  // Away from the start-up work, then checked every hour: one copy a day.
  const backup = () => {
    try { storage.backup(); }
    catch (err) { errorJournal.record({ source: 'storage', code: 'backup_failed', message: 'La copie quotidienne de la base a échoué.', detail: err.message }); }
  };
  setTimeout(backup, 60_000).unref();
  setInterval(backup, 3_600_000).unref();
});

// Stop advertising a bridge that is going away. `exit` covers the normal path;
// the signals cover the IDE shell closing the server — Node's default handler
// is replaced once we listen, so each one has to terminate explicitly.
process.on('exit', unpublishCodestraleBridge);
process.on('exit', claudeCode.killAll); // no Claude Code process outlives the IDE
process.on('exit', antigravity.killAll);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  process.on(signal, async () => {
    unpublishCodestraleBridge();
    macBuilds.shutdown(); // a build goes on alone on the Mac
    await taskService.shutdown();
    for (const id of githubBrowserAuth.flows.keys()) githubBrowserAuth.cancel(id);
    await messengers.shutdown();
    await laboratory.shutdown();
    await vmManager.shutdown(terminalManager);
    process.exit(0);
  });
}
