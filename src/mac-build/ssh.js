// @ts-check
'use strict';

// The SSH link with the Mac, through the ssh program of the system.
//
// * One ed25519 key, used for nothing else, in Zaalis' data folder.
// * The Mac's host key is confirmed by the user, then pinned under an alias of
//   ours: a new IP address changes nothing, a new key blocks everything.
// * ssh runs from the folder of the key and is given bare file names. A
//   Windows account called "Jean Dupont" would otherwise split
//   UserKnownHostsFile, which is a list separated by spaces.
// * What runs on the Mac is always `bash <our script> <verb> <arguments>`,
//   where the arguments are digits (see encode): whatever a project calls its
//   files, nothing of it is ever read by a shell.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { MacError, fromSsh } = require('./errors');

const KEY = 'id_ed25519';
const REMOTE = 'ZaalisBuilds/.zaalis/bin';
// In the packaged server this file is an asset of the snapshot. A Windows
// checkout may give it CRLF line endings, which bash refuses.
const SCRIPT = fs.readFileSync(path.join(__dirname, 'remote-agent.sh'), 'utf8').replace(/\r\n/g, '\n');
const SCRIPT_ID = crypto.createHash('sha256').update(SCRIPT).digest('hex').slice(0, 16);
const SCRIPT_PATH = `${REMOTE}/agent-${SCRIPT_ID}.sh`;
const MISSING = 127;
const BEGIN = Buffer.from('ZAALIS-BEGIN\n');

const HOST = /^(?!-)[A-Za-z0-9._:%-]{1,253}$/;
const USER = /^(?!-)[A-Za-z0-9._-]{1,64}$/;

// Three octal digits a byte: `printf` turns them back on any system.
const encode = (value) => [...Buffer.from(String(value), 'utf8')].map((byte) => byte.toString(8).padStart(3, '0')).join('') || '-';

const windows = process.platform === 'win32';
function systemProgram(name) {
  if (!windows) return name;
  const bundled = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', `${name}.exe`);
  return fs.existsSync(bundled) ? bundled : `${name}.exe`;
}

function fingerprint(blob) {
  return 'SHA256:' + crypto.createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '');
}

// OpenSSH for Windows ignores a private key other accounts can read.
function protectWindows(file) {
  const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : String(process.env.USERNAME || '');
  const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
  const result = spawnSync(icacls, [file, '/inheritance:r', '/grant:r', `${user}:F`], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
  if (result.error || result.status !== 0) throw new Error('Droits de la clé SSH non appliqués : ' + String(result.error?.message || result.stderr || result.stdout).trim().slice(0, 200));
}

// Drops what the login shell of the Mac printed before our script started.
function skipGreeting(onData) {
  let head = Buffer.alloc(0), started = false;
  return (chunk) => {
    if (started) return onData(chunk);
    head = Buffer.concat([head, chunk]);
    const at = head.indexOf(BEGIN);
    if (at < 0) { head = head.subarray(-64 * 1024); return undefined; }
    started = true;
    const rest = head.subarray(at + BEGIN.length);
    return rest.length ? onData(rest) : undefined;
  };
}

class SshLink {
  /** @param {{ directory: string, sshExe?: string | string[], keygenExe?: string, protect?: ((file: string) => void) | null, env?: NodeJS.ProcessEnv }} options */
  constructor({ directory, sshExe = systemProgram('ssh'), keygenExe = systemProgram('ssh-keygen'), protect = windows ? protectWindows : null, env = process.env }) {
    this.directory = directory;
    // The tests put a program written in JavaScript here, with its interpreter.
    const program = Array.isArray(sshExe) ? sshExe : [sshExe];
    this.sshExe = String(program[0]);
    this.sshPrefix = program.slice(1).map(String);
    this.keygenExe = keygenExe;
    this.protect = protect;
    this.env = env;
    this.bash = '/bin/bash';
    this.active = new Set();
  }

  ensureKey() {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = path.join(this.directory, KEY);
    if (!fs.existsSync(file) || !fs.existsSync(file + '.pub')) {
      for (const old of [file, file + '.pub']) fs.rmSync(old, { force: true });
      const made = spawnSync(this.keygenExe, ['-q', '-t', 'ed25519', '-N', '', '-C', 'zaalis-mac-build', '-f', KEY], { cwd: this.directory, windowsHide: true, encoding: 'utf8', timeout: 20000 });
      if (made.error) throw new MacError('ssh_missing', { detail: made.error.message });
      if (made.status !== 0) throw new MacError('ssh_missing', { detail: String(made.stderr).slice(0, 300) });
      if (this.protect) this.protect(file); else fs.chmodSync(file, 0o600);
    }
    return this.publicKey();
  }
  publicKey() {
    const [type, blob] = fs.readFileSync(path.join(this.directory, KEY + '.pub'), 'utf8').trim().split(/\s+/);
    if (type !== 'ssh-ed25519' || !/^[A-Za-z0-9+/]+=*$/.test(blob)) throw new Error('Clé publique SSH illisible.');
    return `${type} ${blob}`;
  }
  forgetKey() { for (const suffix of ['', '.pub']) fs.rmSync(path.join(this.directory, KEY + suffix), { force: true }); }

  knownHosts(mac) { return `known_hosts-${mac.id}`; }
  pin(mac, hostKey) {
    if (!/^ssh-ed25519 [A-Za-z0-9+/]+=*$/.test(hostKey)) throw new Error('Clé du Mac illisible.');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(this.directory, this.knownHosts(mac)), `zaalis-${mac.id} ${hostKey}\n`, { mode: 0o600 });
  }
  unpin(mac) { fs.rmSync(path.join(this.directory, this.knownHosts(mac)), { force: true }); }

  options(mac, { password = false } = {}) {
    if (!HOST.test(String(mac.address)) || !USER.test(String(mac.user))) throw new MacError('name_unknown', { message: 'Adresse ou compte du Mac invalide.' });
    return ['-F', 'none', '-T', '-p', String(mac.port || 22),
      '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${this.knownHosts(mac)}`, '-o', 'GlobalKnownHostsFile=none',
      '-o', `HostKeyAlias=zaalis-${mac.id}`, '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'CheckHostIP=no', '-o', 'UpdateHostKeys=no',
      '-o', 'ConnectTimeout=6', '-o', 'ConnectionAttempts=1', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=3',
      '-o', 'IdentityAgent=none', '-o', 'IdentitiesOnly=yes', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'LogLevel=ERROR',
      ...(password ? ['-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=keyboard-interactive,password', '-o', 'NumberOfPasswordPrompts=1']
        : ['-i', KEY, '-o', 'BatchMode=yes', '-o', 'PreferredAuthentications=publickey']),
      `${mac.user}@${mac.address}`];
  }

  // The key a machine presents, before it is trusted. Nothing is sent to it:
  // no login method is allowed, and the answer lands in a throwaway file.
  async hostKey({ address, port = 22 }) {
    if (!HOST.test(String(address))) throw new MacError('name_unknown');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = `scan-${crypto.randomBytes(6).toString('hex')}`;
    try {
      const result = await this.spawn(['-F', 'none', '-T', '-p', String(port), '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${file}`,
        '-o', 'GlobalKnownHostsFile=none', '-o', 'HostKeyAlias=zaalis-scan', '-o', 'HashKnownHosts=no', '-o', 'HostKeyAlgorithms=ssh-ed25519',
        '-o', 'ConnectTimeout=6', '-o', 'BatchMode=yes', '-o', 'PreferredAuthentications=none', '-o', 'PubkeyAuthentication=no', '-o', 'IdentityAgent=none',
        `zaalis@${address}`, 'true'], { timeout: 12000 });
      let line = '';
      try { line = fs.readFileSync(path.join(this.directory, file), 'utf8').trim(); } catch { /* the connection failed before the key: explained below */ }
      const [, type, blob] = line.split(/\s+/);
      if (type !== 'ssh-ed25519' || !blob) throw new MacError(fromSsh(result.stderr) === 'key_refused' ? 'unreachable' : fromSsh(result.stderr), { detail: result.stderr.trim().slice(0, 300) });
      return { hostKey: `${type} ${blob}`, fingerprint: fingerprint(blob) };
    } finally { for (const name of [file, file + '.old']) fs.rmSync(path.join(this.directory, name), { force: true }); }
  }

  // Runs ssh to its end. `onData` receives stdout as it comes instead of
  // keeping it; `input` is a string, a Buffer or a readable stream.
  /** @returns {Promise<{ code: number, stdout: Buffer, stderr: string, timedOut: boolean }>} */
  spawn(args, { input = null, timeout = 30000, onData = null, signal = null } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new MacError('connection_lost'));
      const child = spawn(this.sshExe, [...this.sshPrefix, ...args], { cwd: this.directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: this.env });
      this.active.add(child);
      const chunks = []; let stderr = '', timedOut = false, failure = null;
      // Killed on purpose: what may still hold its pipes is not waited for.
      const cut = () => { child.once('exit', () => { child.stdout.destroy(); child.stderr.destroy(); }); child.kill(); };
      const timer = timeout ? setTimeout(() => { timedOut = true; cut(); }, timeout) : null;
      const abort = () => cut();
      signal?.addEventListener('abort', abort, { once: true });
      const finish = () => { if (timer) clearTimeout(timer); signal?.removeEventListener('abort', abort); this.active.delete(child); };
      child.on('error', (error) => { finish(); reject(error.code === 'ENOENT' ? new MacError('ssh_missing') : error); });
      child.stdout.on('data', (chunk) => {
        if (!onData) { chunks.push(chunk); return; }
        // A consumer that cannot keep up (slow disk) holds the stream back.
        const wait = onData(chunk);
        if (wait && typeof wait.then === 'function') {
          child.stdout.pause();
          wait.then(() => child.stdout.resume(), (error) => { failure = error; cut(); });
        }
      });
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
      child.stdin.on('error', () => { /* the Mac closed the stream: the exit code says why */ });
      child.on('close', (code) => {
        finish();
        if (failure) reject(failure);
        else resolve({ code: code ?? 255, stdout: Buffer.concat(chunks), stderr, timedOut });
      });
      if (input && typeof input.pipe === 'function') {
        input.on('error', (error) => { failure = error; cut(); });
        input.pipe(child.stdin);
      } else child.stdin.end(input || undefined);
    });
  }

  // One verb of the script on the Mac, installed there on first use.
  async run(mac, verb, args = [], options = {}) {
    const command = [this.bash, SCRIPT_PATH, verb, ...args.map(encode)];
    const call = async () => {
      const filter = skipGreeting(options.onData);
      const result = await this.spawn([...this.options(mac), ...command], { ...options, ...(options.onData ? { onData: filter } : {}) });
      if (!options.onData) { const at = result.stdout.indexOf(BEGIN); result.stdout = at < 0 ? Buffer.alloc(0) : result.stdout.subarray(at + BEGIN.length); }
      return result;
    };
    let result = await call();
    if (result.code === MISSING) {
      // A stream cannot be replayed: `prepare` is called before those verbs.
      if (options.input && typeof options.input.pipe === 'function') throw new MacError('connection_lost', { detail: 'script absent' });
      await this.prepare(mac);
      result = await call();
    }
    return this.checked(result);
  }
  async prepare(mac) {
    const partial = `${SCRIPT_PATH}.part`;
    const base = this.options(mac);
    this.checked(await this.spawn([...base, 'mkdir', '-p', REMOTE], { timeout: 20000 }));
    this.checked(await this.spawn([...base, 'dd', `of=${partial}`], { input: SCRIPT, timeout: 20000 }));
    this.checked(await this.spawn([...base, 'mv', '-f', partial, SCRIPT_PATH], { timeout: 20000 }));
  }
  checked(result) {
    if (result.code === 0) return result;
    if (result.timedOut) throw new MacError('unreachable', { detail: 'délai dépassé' });
    if (result.code === 255) throw new MacError(fromSsh(result.stderr), { detail: result.stderr.trim().slice(0, 300) });
    const said = /^ZAALIS-ERROR (\w+)(?: (.*))?$/m.exec(result.stderr);
    if (said) throw new MacError(said[1], { detail: said[2] || '' });
    if (/No space left on device|disk full/i.test(result.stderr)) throw new MacError('disk_full');
    throw Object.assign(new MacError('connection_lost', { message: 'Le Mac a répondu par une erreur.', detail: result.stderr.trim().slice(0, 400) }), { exit: result.code });
  }

  stopAll() { for (const child of this.active) child.kill(); }
}

module.exports = { SshLink, SCRIPT, SCRIPT_ID, SCRIPT_PATH, encode, fingerprint, systemProgram, HOST, USER };
