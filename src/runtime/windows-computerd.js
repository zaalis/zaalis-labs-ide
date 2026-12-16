'use strict';

// Client of zaalis-computerd (lot 3), the native Windows desktop engine: one
// long-lived process speaking JSON lines on stdin/stdout, with the same
// actions and the same answers as the PowerShell bridge of windows-computer.js,
// without starting PowerShell and compiling C# for every action (~0.43 s).
//
//   request  {"id":1,"action":{...the action, unchanged...}}
//   answer   {"id":1,"result":{...}}
//   cancel   {"cancel":1}   (a stop: the gesture in progress ends at once and
//                            releases what it held)
//
// The PowerShell bridge stays the fallback: for the actions the engine does
// not carry (application launch, clipboard, menus), when the binary is
// missing, when ZAALIS_COMPUTER_ENGINE=powershell, and after repeated crashes.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');

const EXE = 'zaalis-computerd.exe';
// What the engine does itself; everything else goes to PowerShell.
const NATIVE_ACTIONS = new Set(['status', 'request_permissions', 'cursor_position', 'move', 'click', 'double_click', 'triple_click', 'drag', 'scroll',
  'type', 'key', 'hold_key', 'mouse_down', 'mouse_up', 'release_inputs', 'observe', 'inspect', 'batch', 'wait']);
// Reading the screen changes nothing: after a crash it can be asked again of
// PowerShell. A gesture cannot, since it may already have happened.
const READ_ONLY = new Set(['status', 'request_permissions', 'cursor_position', 'observe', 'inspect']);
const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 60_000;

function findComputerd() {
  const root = path.resolve(__dirname, '..', '..');
  const candidates = [
    process.env.ZAALIS_COMPUTERD_PATH,
    // Packaged: beside zaalis-server.exe.
    path.join(path.dirname(process.execPath), EXE),
    path.join(root, 'native', 'dist', EXE),
    path.join(root, 'rust', 'target', 'release', EXE),
    path.join(root, 'rust', 'target', 'debug', EXE),
  ].filter(Boolean);
  return candidates.find((candidate) => { try { return fs.statSync(candidate).isFile(); } catch { return false; } }) || '';
}

function supports(action) {
  if (!action || !NATIVE_ACTIONS.has(action.action)) return false;
  if (action.action === 'batch') return Array.isArray(action.actions) && action.actions.every((step) => step && step.action !== 'batch' && NATIVE_ACTIONS.has(step.action));
  return true;
}

class Computerd {
  // `executable`/`args`: another engine (tests drive a fake one).
  constructor({ executable, args = [] } = {}) {
    this.args = args;
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.crashes = [];
    this.executable = executable;
  }

  available() {
    if (process.platform !== 'win32' && !this.args.length) return false;
    if (this.executable === undefined) this.executable = findComputerd();
    return !!this.executable;
  }

  // Disabled after CRASH_LIMIT crashes in a minute: PowerShell takes over.
  healthy() {
    const now = Date.now();
    this.crashes = this.crashes.filter((at) => now - at < CRASH_WINDOW_MS);
    return this.crashes.length < CRASH_LIMIT;
  }

  start() {
    if (this.child) return this.child;
    const child = spawn(this.executable, this.args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.child = child;
    child.stdin.on('error', () => {});
    // An idle engine never keeps Node alive (tests, the CLI): only a request
    // in progress does, through its own timer.
    child.unref();
    child.stdin.unref?.();
    child.stdout.unref?.();
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      entry.finish(message.result && typeof message.result === 'object' ? message.result : { ok: false, error: 'computerd-invalid-response' });
    });
    const gone = (code) => {
      if (this.child !== child) return;
      this.child = null;
      // An exit while nothing was asked (the server shutting it) is no crash.
      if (this.pending.size || (code !== 0 && code !== null)) this.crashes.push(Date.now());
      for (const [id, entry] of this.pending) { this.pending.delete(id); entry.finish({ ok: false, error: 'computerd-exited', crashed: true }); }
    };
    child.once('exit', gone);
    child.once('error', () => gone(-1));
    return child;
  }

  send(message) {
    try { this.child.stdin.write(JSON.stringify(message) + '\n'); return true; } catch { return false; }
  }

  request(action, { signal, timeout }) {
    if (signal && signal.aborted) return Promise.resolve({ ok: false, error: 'stopped' });
    this.start();
    const id = this.nextId++;
    return new Promise((resolve) => {
      let timer = null;
      const finish = (result) => {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', abort);
        resolve(result);
      };
      const cut = (result) => {
        if (!this.pending.delete(id)) return;
        if (this.child) this.send({ cancel: id });
        finish(result);
      };
      const abort = () => cut({ ok: false, error: 'stopped' });
      this.pending.set(id, { finish });
      if (signal) signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => cut({ ok: false, error: `timeout: the desktop did not answer within ${Math.round(timeout / 1000)} s; inspect again before retrying` }), timeout);
      if (!this.send({ id, action })) { this.pending.delete(id); finish({ ok: false, error: 'computerd-exited', crashed: true }); }
    });
  }

  stop() {
    if (this.child) { try { this.child.kill(); } catch {} }
    this.child = null;
  }
}

const engine = new Computerd();

module.exports = {
  available: () => engine.available(),
  healthy: () => engine.healthy(),
  supports,
  request: (action, options) => engine.request(action, options),
  stop: () => engine.stop(),
  READ_ONLY,
  NATIVE_ACTIONS,
  findComputerd,
  Computerd,
};
