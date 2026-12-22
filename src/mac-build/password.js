// @ts-check
'use strict';

// Fallback without the assistant: the user types the password of the Mac
// once, to install the key of this PC. ssh only reads a password from a
// terminal, so it runs in one. The password goes from the request to that
// terminal: it is never stored, logged, or placed in an error message.

const { MacError, fromSsh } = require('./errors');

const DONE = 'ZAALIS-KEY-OK';
const PROMPT = /password[^\n]*:\s*$|mot de passe[^\n]*:\s*$/i;

// Only letters, digits and "+/=" vary here: nothing to quote.
function installCommand(publicKey) {
  if (!/^ssh-ed25519 [A-Za-z0-9+/]+=*$/.test(publicKey)) throw new Error('Clé publique inattendue.');
  // `restrict`: this key opens no tunnel, no agent forwarding and no terminal.
  return `mkdir -p .ssh && chmod 700 .ssh && touch .ssh/authorized_keys && chmod 600 .ssh/authorized_keys && printf '\\nrestrict ${publicKey} zaalis\\n' >> .ssh/authorized_keys && echo ${DONE}`;
}

/**
 * @param {import('./ssh').SshLink} link
 * @param {{ id: string, address: string, user: string, port?: number }} mac its host key is already confirmed and pinned
 * @param {string} password
 * @param {{ pty?: any, timeout?: number }} [options]
 */
function installKeyWithPassword(link, mac, password, { pty = require('../runtime/terminal-manager').ptyModule(), timeout = 45000 } = {}) {
  const secret = String(password || '');
  if (!secret || /[\r\n\0]/.test(secret)) return Promise.reject(new MacError('password_refused'));
  if (!pty) return Promise.reject(new MacError('password_unavailable'));
  const command = installCommand(link.ensureKey());
  return new Promise((resolve, reject) => {
    let terminal;
    try {
      terminal = pty.spawn(link.sshExe, [...link.sshPrefix, ...link.options(mac, { password: true }), command], { cwd: link.directory, cols: 400, rows: 30, env: link.env, name: 'dumb' });
    } catch { reject(new MacError('password_unavailable')); return; }
    let output = '', sent = false, over = false;
    const finish = (error) => {
      if (over) return;
      over = true; clearTimeout(timer);
      try { terminal.kill(); } catch { /* already ended */ }
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => finish(new MacError('unreachable')), timeout);
    terminal.onData((data) => {
      // Terminal control sequences would hide the end of the prompt.
      output = (output + data).slice(-8000).replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, '');
      if (output.includes(DONE)) { finish(null); return; }
      if (!PROMPT.test(output)) return;
      if (sent) { finish(new MacError('password_refused')); return; }
      sent = true; output = '';
      terminal.write(secret + '\r');
    });
    terminal.onExit(() => {
      if (output.includes(DONE)) { finish(null); return; }
      const code = fromSsh(output);
      finish(new MacError(code === 'key_refused' ? 'password_refused' : code));
    });
  });
}

module.exports = { installKeyWithPassword, installCommand };
