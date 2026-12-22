// @ts-check
'use strict';

// The PC's side of the association with the Mac assistant. The messages and
// the way the six digits are made are described in
// native/mac-assistant/Sources/Pairing.swift.

const net = require('node:net');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { MacError } = require('./errors');

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest();
const commitment = (nonce, key) => sha256(`zaalis-commit-1\n${nonce}\n${key}`).toString('hex');
const digits = ({ key, hostKey, user, pcNonce, macNonce }) => String(sha256(`zaalis-code-1\n${key}\n${hostKey}\n${user}\n${pcNonce}\n${macNonce}`).readUIntBE(0, 6) % 1000000).padStart(6, '0');
const isKey = (text) => /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(String(text));
const LINE = 4096;

/**
 * One association. States: connecting → login (« Session à distance » is off)
 * → code (the user compares) → allowed; or refused, failed.
 */
class MacPairing extends EventEmitter {
  /** @param {{ address: string, port: number, key: string, name?: string, connect?: (options: any) => import('node:net').Socket, limit?: number }} options */
  constructor({ address, port, key, name = os.hostname(), connect = net.connect, limit = 600000 }) {
    super();
    this.state = 'connecting'; this.code = ''; this.error = null; this.address = address; this.key = key; this.mac = null;
    this.nonce = crypto.randomBytes(32).toString('hex'); this.pending = '';
    this.socket = connect({ host: address, port });
    this.socket.setEncoding('utf8');
    this.socket.on('connect', () => this.send({ zaalis: 1, type: 'hello', name, commit: commitment(this.nonce, key) }));
    this.socket.on('data', (part) => {
      this.pending += part;
      for (let end; (end = this.pending.indexOf('\n')) >= 0 && !this.over;) { const line = this.pending.slice(0, end); this.pending = this.pending.slice(end + 1); this.receive(line); }
      if (this.pending.length > LINE) this.fail(new MacError('assistant_failed'));
    });
    this.socket.on('error', () => this.fail(new MacError(this.state === 'connecting' ? 'assistant_away' : 'assistant_closed')));
    this.socket.on('close', () => this.fail(new MacError(this.state === 'connecting' ? 'assistant_busy' : 'assistant_closed')));
    this.timer = setTimeout(() => this.fail(new MacError(this.state === 'connecting' ? 'assistant_away' : 'assistant_closed')), 8000);
    this.limit = setTimeout(() => this.fail(new MacError('assistant_closed')), limit);
  }
  get over() { return ['allowed', 'refused', 'failed'].includes(this.state); }
  send(message) { this.socket.write(JSON.stringify(message) + '\n'); }
  become(state) {
    if (this.over) return;
    this.state = state; clearTimeout(this.timer);
    if (this.over) { clearTimeout(this.limit); this.socket.destroy(); }
    this.emit('change');
  }
  fail(error) { if (this.over) return; this.error = error; this.become('failed'); }
  receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { return this.fail(new MacError('assistant_failed')); }
    if (message?.type === 'wait' && this.state === 'connecting') return this.become('login');
    if (message?.type === 'mac' && ['connecting', 'login'].includes(this.state)) {
      const { hostKey, user, nonce, host, port } = message;
      if (!isKey(hostKey) || !/^[0-9a-f]{64}$/.test(nonce) || typeof user !== 'string' || !user || user.length > 200) return this.fail(new MacError('assistant_failed'));
      this.mac = { address: this.address, port: Number(port) || 22, user, hostKey, host: /^[\w-]+\.local$/i.test(host) ? host : '' };
      this.code = digits({ key: this.key, hostKey, user, pcNonce: this.nonce, macNonce: nonce });
      this.send({ type: 'reveal', nonce: this.nonce, key: this.key });
      return this.become('code');
    }
    if (message?.type === 'done' && this.state === 'code') return this.become('allowed');
    if (message?.type === 'refused' && this.state === 'code') return this.become('refused');
    return this.fail(new MacError(message?.code === 'write' ? 'assistant_write' : message?.code === 'version' ? 'assistant_version' : 'assistant_failed'));
  }
  cancel() { this.fail(new MacError('assistant_closed')); }
}

module.exports = { MacPairing, commitment, digits, isKey };
