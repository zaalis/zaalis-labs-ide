'use strict';
// Step 1 of the Mac build: key, host key, association, tools.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeMac, newHostKey, posix } = require('./helpers/fake-mac');
const { SCRIPT_PATH, encode, fingerprint } = require('../src/mac-build/ssh');
const { fromSsh, describe } = require('../src/mac-build/errors');
const { parseProbe, obstacle, compareVersions, report } = require('../src/mac-build/toolchain');
const { installKeyWithPassword, installCommand } = require('../src/mac-build/password');
const mdns = require('../src/mac-build/mdns');
const skip = posix ? false : 'the pretend Mac needs a POSIX system';

test('a dedicated ed25519 key is created once and only its owner can read it', { skip }, () => {
  const mac = fakeMac();
  try {
    const key = path.join(mac.link.directory, 'id_ed25519'), before = fs.readFileSync(key, 'utf8');
    assert.match(before, /BEGIN OPENSSH PRIVATE KEY/);
    assert.equal(fs.statSync(key).mode & 0o777, 0o600);
    assert.match(mac.link.ensureKey(), /^ssh-ed25519 /);
    assert.equal(fs.readFileSync(key, 'utf8'), before);
  } finally { mac.dispose(); }
});

test('the host key is read without trusting it, then pinned; a new one blocks everything', { skip }, async () => {
  const mac = fakeMac({ authorized: false });
  try {
    const seen = await mac.link.hostKey({ address: '192.168.1.40' });
    assert.equal(seen.hostKey, mac.config.hostKey);
    assert.equal(seen.fingerprint, fingerprint(mac.config.hostKey.split(' ')[1]));
    assert.deepEqual(fs.readdirSync(mac.link.directory).sort(), ['id_ed25519', 'id_ed25519.pub'], 'nothing is kept before the user confirms');
    // Not pinned yet: no connection at all.
    await assert.rejects(mac.link.run(mac.record, 'version'), { code: 'fingerprint_changed' });
    mac.link.pin(mac.record, seen.hostKey);
    await assert.rejects(mac.link.run(mac.record, 'version'), { code: 'key_refused' });
    mac.set({ hostKey: newHostKey() });
    await assert.rejects(mac.link.run(mac.record, 'version'), (error) => error.code === 'fingerprint_changed' && /dissociez/.test(error.fix));
    for (const { options, command } of mac.connections()) {
      if (options.PreferredAuthentications === 'none') assert.equal(options.StrictHostKeyChecking, 'accept-new');
      else assert.equal(options.StrictHostKeyChecking, 'yes', command);
    }
  } finally { mac.dispose(); }
});

test('the script installs itself, and a greeting of the login shell is ignored', { skip }, async () => {
  const mac = fakeMac();
  try {
    mac.set({ greeting: 'Bienvenue !' });
    assert.equal((await mac.link.run(mac.record, 'version')).stdout.toString(), 'ok\n');
    assert.ok(fs.existsSync(path.join(mac.home, SCRIPT_PATH)));
    const count = mac.connections().length;
    const streamed = [];
    await mac.link.run(mac.record, 'version', [], { onData: (chunk) => { streamed.push(chunk); } });
    assert.equal(Buffer.concat(streamed).toString(), 'ok\n');
    assert.equal(mac.connections().length, count + 1, 'installed once');
  } finally { mac.dispose(); }
});

test('no argument can become a command on the Mac', { skip }, async () => {
  const mac = fakeMac();
  try {
    for (const nasty of ['$(touch pwned)', '`touch pwned`', "'; touch pwned; '", '../../etc', 'a\ntouch pwned', '-rf']) {
      assert.match(encode(nasty), /^\d+$/);
      await assert.rejects(mac.link.run(mac.record, 'hashes', [nasty], { input: '' }), { code: 'bad_argument' });
    }
    assert.deepEqual(fs.readdirSync(mac.home).filter((name) => name.includes('pwned')), []);
    await assert.rejects(mac.link.run({ ...mac.record, address: '-oProxyCommand=touch pwned' }, 'version'), /invalide/);
    await assert.rejects(mac.link.run({ ...mac.record, user: 'a b' }, 'version'), /invalide/);
  } finally { mac.dispose(); }
});

test('each failure of the link has its own explanation', { skip }, async () => {
  const mac = fakeMac();
  try {
    mac.set({ offline: true });
    await assert.rejects(mac.link.run(mac.record, 'version'), { code: 'unreachable' });
    mac.set({ offline: false, loginDisabled: true });
    await assert.rejects(mac.link.run(mac.record, 'version'), (error) => error.code === 'login_disabled' && /Session à distance/.test(error.fix));
    mac.set({ loginDisabled: false, hosts: ['autre'] });
    await assert.rejects(mac.link.run(mac.record, 'version'), { code: 'name_unknown' });
    mac.link.sshExe = path.join(mac.root, 'absent');
    await assert.rejects(mac.link.run(mac.record, 'version'), { code: 'ssh_missing' });
  } finally { mac.dispose(); }
  assert.equal(fromSsh('client_loop: send disconnect: Connection reset'), 'connection_lost');
  assert.deepEqual(Object.keys(describe(new Error('x'))), ['code', 'message', 'fix']);
});

for (const [cpu, session, arch, translated] of [['arm64', 'arm64', 'arm64', false], ['arm64', 'x86_64', 'arm64', true], ['x86_64', 'x86_64', 'x64', false]]) {
  test(`the tools of a ${cpu} Mac are found (session ${session})`, { skip }, async () => {
    const mac = fakeMac({ cpu, session });
    try {
      const tools = parseProbe((await mac.link.run(mac.record, 'probe')).stdout);
      assert.equal(tools.mac, true);
      assert.equal(tools.arch, arch);
      assert.equal(tools.rosettaSession, translated);
      assert.equal(tools.runsIntel, true);
      assert.deepEqual([tools.macos, tools.xcode, tools.iosSdk, tools.node, tools.cargo, tools.name], ['15.5', '16.4', '18.5', '22.0.0', '1.90.0', 'MacBook de test']);
      assert.deepEqual(tools.rustTargets, [cpu === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin']);
      assert.ok(tools.freeBytes > 0);
      assert.equal(obstacle(tools, { needs: ['xcode', 'ios', 'node', 'rust'], rustTargets: ['x86_64-apple-darwin', 'aarch64-apple-darwin'] }), '', 'rustup adds the other target');
      assert.equal(obstacle(tools, { needs: ['flutter'] }), 'flutter_missing');
    } finally { mac.dispose(); }
  });
}

test('a Mac without Xcode, or with its licence pending, is told apart; no installation window is opened there', { skip }, async () => {
  const mac = fakeMac();
  try {
    mac.write('no-license', '');
    let tools = parseProbe((await mac.link.run(mac.record, 'probe')).stdout);
    assert.equal(obstacle(tools, { needs: ['xcode'] }), 'xcode_license');
    mac.remove('no-license'); mac.write('developer', '/Library/Developer/CommandLineTools\n');
    tools = parseProbe((await mac.link.run(mac.record, 'probe')).stdout);
    assert.equal(obstacle(tools, { needs: ['xcode'] }), 'xcode_missing');
    assert.equal(obstacle(tools, { needs: ['tools'] }), '');
    mac.remove('developer');
    mac.program('xcodebuild', 'touch "$FAKE_MAC/stub-called"');
    tools = parseProbe((await mac.link.run(mac.record, 'probe')).stdout);
    assert.equal(obstacle(tools, { needs: ['tools'] }), 'tools_missing');
    assert.ok(!fs.existsSync(path.join(mac.root, 'mac', 'stub-called')));
    assert.deepEqual(report(tools).map((item) => item.code), ['tools_missing', 'xcode_missing']);
  } finally { mac.dispose(); }
  assert.ok(compareVersions('15.3', '15.10') < 0 && compareVersions('16', '15.3') > 0 && compareVersions('16', '16.0') === 0);
});

test('the password of the Mac installs the key once and is written nowhere', { skip }, async (t) => {
  if (!require('../src/runtime/terminal-manager').ptyModule()) return t.skip('node-pty is not available');
  const mac = fakeMac({ authorized: false, password: 'S3cret du Mac' });
  try {
    mac.link.pin(mac.record, mac.config.hostKey);
    fs.mkdirSync(path.join(mac.home, '.ssh')); fs.writeFileSync(path.join(mac.home, '.ssh', 'authorized_keys'), 'ssh-ed25519 AAAAautre quelqu’un d’autre');
    await assert.rejects(installKeyWithPassword(mac.link, mac.record, 'mauvais'), (error) => error.code === 'password_refused' && !/mauvais/.test(error.message + error.detail));
    await installKeyWithPassword(mac.link, mac.record, 'S3cret du Mac');
    const keys = fs.readFileSync(path.join(mac.home, '.ssh', 'authorized_keys'), 'utf8');
    assert.match(keys, /^ssh-ed25519 AAAAautre quelqu’un d’autre\n/, 'the other keys stay');
    assert.ok(keys.includes(`restrict ${mac.link.publicKey()} zaalis`));
    assert.equal((await mac.link.run(mac.record, 'version')).stdout.toString(), 'ok\n');
    // Dissociation removes our line, and only ours.
    await mac.link.run(mac.record, 'revoke', [mac.link.publicKey().split(' ')[1]]);
    assert.equal(fs.readFileSync(path.join(mac.home, '.ssh', 'authorized_keys'), 'utf8').trim(), 'ssh-ed25519 AAAAautre quelqu’un d’autre');
    await assert.rejects(mac.link.run(mac.record, 'version'), { code: 'key_refused' });
    const written = fs.readdirSync(mac.root, { recursive: true, withFileTypes: true }).filter((item) => item.isFile() && item.name !== 'config.json')
      .map((item) => fs.readFileSync(path.join(item.parentPath, item.name), 'utf8')).join('\n');
    assert.ok(!written.includes('S3cret du Mac'));
  } finally { mac.dispose(); }
  assert.throws(() => installCommand("ssh-ed25519 AAAA' ; rm -rf ~"));
});

test('Bonjour answers become machines, and a damaged packet is ignored', async () => {
  const dgram = require('node:dgram');
  const label = (name) => Buffer.concat([...name.map((part) => Buffer.concat([Buffer.from([Buffer.byteLength(part)]), Buffer.from(part)])), Buffer.from([0])]);
  const record = (name, type, data) => { const head = Buffer.alloc(10); head.writeUInt16BE(type, 0); head.writeUInt16BE(1, 2); head.writeUInt32BE(120, 4); head.writeUInt16BE(data.length, 8); return Buffer.concat([label(name), head, data]); };
  const srv = (port, name) => { const head = Buffer.alloc(6); head.writeUInt16BE(port, 4); return Buffer.concat([head, label(name)]); };
  const instance = ['Mac de J. Dupont', '_ssh', '_tcp', 'local'], host = ['Mac-de-J', 'local'];
  const answers = [record(['_ssh', '_tcp', 'local'], 12, label(instance)), record(instance, 33, srv(22, host)), record(host, 1, Buffer.from([127, 0, 0, 1]))];
  const header = Buffer.alloc(12); header.writeUInt16BE(0x8400, 2); header.writeUInt16BE(answers.length, 6);
  const server = dgram.createSocket('udp4');
  await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve));
  server.on('message', (_message, from) => {
    server.send(Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 9, 0, 0, 0, 0, 0xc0, 12]), from.port, from.address);
    server.send(Buffer.concat([header, ...answers]), from.port, from.address);
  });
  try {
    const network = { addresses: ['127.0.0.1'], group: '127.0.0.1', port: server.address().port };
    const found = await mdns.browse({ wait: 400, ...network });
    assert.equal(found.machines.length, 1);
    assert.deepEqual([found.machines[0].name, found.machines[0].host, found.machines[0].sshPort, found.machines[0].addresses], ['Mac de J. Dupont', 'Mac-de-J.local', 22, ['127.0.0.1']]);
    const begun = Date.now();
    assert.deepEqual((await mdns.browse({ wait: 5000, host: 'mac-de-j.local', ...network })).addresses, ['127.0.0.1']);
    assert.ok(Date.now() - begun < 2000, 'stops as soon as the address is known');
  } finally { server.close(); }
});
