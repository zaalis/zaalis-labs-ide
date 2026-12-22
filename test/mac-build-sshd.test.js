'use strict';
// The same link against a real OpenSSH server on this machine, when there is
// one: options, pinned keys and quoting are then judged by the real programs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { SshLink } = require('../src/mac-build/ssh');
const { fakeMac } = require('./helpers/fake-mac');

const sshd = ['/usr/sbin/sshd', '/usr/local/sbin/sshd'].find((file) => fs.existsSync(file));
const usable = process.platform === 'linux' && sshd && spawnSync('ssh', ['-V']).status === 0;
const freePort = () => new Promise((resolve) => { const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });

test('real OpenSSH: pinned key, script, changed key, dissociation', { skip: usable ? false : 'no OpenSSH server here' }, async (t) => {
  if (process.getuid() === 0) fs.mkdirSync('/run/sshd', { recursive: true });
  const mac = fakeMac(), port = await freePort(), etc = path.join(mac.root, 'etc');
  fs.mkdirSync(etc);
  const hostKey = path.join(etc, 'host key');
  const makeKey = () => { fs.rmSync(hostKey, { force: true }); fs.rmSync(hostKey + '.pub', { force: true }); assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey]).status, 0); };
  makeKey();
  // The session starts in the pretend home, as it would on the Mac.
  const wrapper = path.join(etc, 'session.sh');
  fs.writeFileSync(wrapper, `#!/bin/bash\nexport HOME='${mac.home}' FAKE_MAC='${path.join(mac.root, 'mac')}'\nexport PATH="$FAKE_MAC/bin:$PATH"\ncd "$HOME" && exec "\${ZAALIS_SHELL:-/bin/sh}" -c "$SSH_ORIGINAL_COMMAND"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(etc, 'sshd_config'), [`Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey "${hostKey}"`, `AuthorizedKeysFile "${mac.home}/.ssh/authorized_keys"`,
    'StrictModes no', 'UsePAM no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PermitRootLogin yes', 'PidFile none', `ForceCommand '${wrapper}'`].join('\n'));
  let server;
  const start = async () => {
    server = spawn(sshd, ['-D', '-e', '-f', path.join(etc, 'sshd_config')], { stdio: ['ignore', 'ignore', 'pipe'] });
    let log = ''; server.stderr.on('data', (chunk) => { log += chunk; });
    for (let i = 0; !/Server listening/.test(log); i++) { if (i > 100) throw new Error('sshd: ' + log); await new Promise((resolve) => setTimeout(resolve, 50)); }
  };
  await start();
  const link = new SshLink({ directory: mac.link.directory });
  const record = { id: 'vrai', address: '127.0.0.1', user: os.userInfo().username, port };
  try {
    const seen = await link.hostKey(record);
    assert.equal(seen.hostKey, fs.readFileSync(hostKey + '.pub', 'utf8').split(' ').slice(0, 2).join(' '));
    link.pin(record, seen.hostKey);
    assert.equal((await link.run(record, 'version')).stdout.toString(), 'ok\n');
    const tools = (await link.run(record, 'probe')).stdout.toString();
    assert.match(tools, /^cpu=arm64$/m);
    // A file name made to hurt, through the real chain.
    const nasty = "it's $(touch pwned) é\\'.txt";
    await link.run(record, 'put', ['projet-1', 'run-1', 'command.sh'], { input: 'echo ok' });
    fs.writeFileSync(path.join(mac.home, 'ZaalisBuilds', nasty), 'x');
    await assert.rejects(link.run(record, 'fetch', ['projet-1', 'run-1', nasty, '0']), { code: 'bad_download' });
    assert.ok(!fs.existsSync(path.join(mac.home, 'pwned')));

    server.kill(); await new Promise((resolve) => server.once('exit', resolve));
    await assert.rejects(link.run(record, 'version'), { code: 'login_disabled' });
    makeKey(); await start();
    await assert.rejects(link.run(record, 'version'), { code: 'fingerprint_changed' });
    link.pin(record, (await link.hostKey(record)).hostKey);
    await link.run(record, 'revoke', [link.publicKey().split(' ')[1]]);
    await assert.rejects(link.run(record, 'version'), { code: 'key_refused' });
  } finally { server.kill(); mac.dispose(); }
});
