'use strict';
// Step 5: the Mac assistant, its download and the six digits.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { fakeMac, posix } = require('./helpers/fake-mac');
const { Workshop } = require('../src/mac-build/manager');
const { MacPairing, commitment, digits } = require('../src/mac-build/pairing');
const { AssistantServer } = require('../src/mac-build/assistant-server');
const skip = posix ? false : 'the pretend Mac needs a POSIX system';
const until = async (check, what, limit = 10000) => { const end = Date.now() + limit; for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) assert.fail(`never happened: ${what}`); await new Promise((resolve) => setTimeout(resolve, 15)); } };

// The assistant as native/mac-assistant/Sources/Pairing.swift does it.
async function assistant({ hostKey, home, user = 'marie', cheat = {} }) {
  const seen = { code: '', name: '', sockets: 0 }, nonce = crypto.randomBytes(32).toString('hex');
  const server = net.createServer((socket) => {
    seen.sockets++; socket.setEncoding('utf8'); socket.on('error', () => {});
    let commit = '';
    const send = (message) => socket.write(JSON.stringify(message) + '\n');
    seen.login = () => send({ type: 'mac', name: 'MacBook', host: 'MacBook-de-test.local', user, port: 22, hostKey, nonce, ...cheat });
    seen.raw = (text) => socket.write(text);
    socket.on('data', (data) => { for (const line of data.split('\n').filter(Boolean)) {
      const message = JSON.parse(line);
      if (message.type === 'hello') { commit = message.commit; seen.name = message.name; send({ type: 'wait', reason: 'remote_login' }); }
      if (message.type === 'reveal') {
        assert.equal(commitment(message.nonce, message.key), commit);
        seen.code = digits({ key: message.key, hostKey, user, pcNonce: message.nonce, macNonce: nonce });
        seen.allow = () => { fs.mkdirSync(path.join(home, '.ssh'), { recursive: true }); fs.appendFileSync(path.join(home, '.ssh', 'authorized_keys'), `restrict ${message.key} zaalis\n`); send({ type: 'done' }); };
        seen.refuse = () => send({ type: 'refused' });
      }
    } });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { seen, port: server.address().port, close: () => server.close() };
}
function workshop(mac, options = {}) {
  return new Workshop({ directory: path.join(mac.data, 'mac-build'), owner: 'moi', options: { link: mac.link, browse: async () => ({ machines: [], addresses: [] }), presence: { knock: async () => 'open', lookup: async () => [], browse: async () => ({ addresses: [] }) }, ...options } });
}

test('the same six digits on both sides, both confirmed, then the Mac is associated without a password', { skip }, async () => {
  const mac = fakeMac({ authorized: false }), helper = await assistant({ hostKey: mac.config.hostKey, home: mac.home }), shop = workshop(mac);
  try {
    shop.pair({ address: '127.0.0.1', port: helper.port });
    await until(() => shop.pairingView().pair.state === 'login', '« Session à distance » is asked for');
    helper.seen.login();
    const { code } = await until(() => (shop.pairingView().pair.state === 'code' && helper.seen.code ? shop.pairingView().pair : null), 'the code');
    assert.match(code, /^\d{6}$/); assert.equal(code, helper.seen.code);
    helper.seen.allow();
    await until(() => shop.pairingView().pair.state === 'allowed', 'the Mac allowed');
    assert.equal(shop.data.macs.length, 0, 'nothing is trusted before the user has compared the code here too');
    assert.throws(() => shop.confirmPairing('000000x'), { code: 'gone' });
    shop.confirmPairing(code);
    await until(() => shop.pairingView().pair.state === 'done', 'the association');
    assert.equal(shop.data.macs[0].name, 'MacBook de test');
    assert.equal(shop.view && (await shop.view('')).macs[0].presence.status, 'ready');
  } finally { shop.close(); helper.close(); mac.dispose(); }
});

test('a refusal, another host key, a wrong message or an absent assistant associate nothing', { skip }, async () => {
  const mac = fakeMac({ authorized: false });
  const other = require('./helpers/fake-mac').newHostKey();
  try {
    let helper = await assistant({ hostKey: mac.config.hostKey, home: mac.home }), shop = workshop(mac);
    shop.pair({ address: '127.0.0.1', port: helper.port }); await until(() => shop.pairingView().pair.state === 'login', 'login'); helper.seen.login();
    await until(() => helper.seen.refuse, 'the reveal'); shop.confirmPairing(shop.pairingView().pair.code); helper.seen.refuse();
    await until(() => shop.pairingView().pair.state === 'refused', 'refused'); assert.equal(shop.data.macs.length, 0);
    shop.close(); helper.close();
    // Someone in the middle shows their own key: the digits differ.
    helper = await assistant({ hostKey: mac.config.hostKey, home: mac.home, cheat: { hostKey: other } }); shop = workshop(mac);
    shop.pair({ address: '127.0.0.1', port: helper.port }); await until(() => shop.pairingView().pair.state === 'login', 'login'); helper.seen.login();
    await until(() => helper.seen.code, 'the code'); assert.notEqual(shop.pairingView().pair.code, helper.seen.code);
    // Even confirmed by mistake, the real Mac does not have that key: blocked.
    shop.confirmPairing(shop.pairingView().pair.code); helper.seen.allow();
    await until(() => shop.pairingView().pair.state === 'failed', 'the failure'); assert.equal(shop.pairingView().pair.error.code, 'fingerprint_changed'); assert.equal(shop.data.macs.length, 0);
    shop.close(); helper.close();
    for (const cheat of [{ hostKey: 'ssh-rsa AAAA' }, { nonce: 'zz' }, { user: '' }]) {
      helper = await assistant({ hostKey: mac.config.hostKey, home: mac.home, cheat }); shop = workshop(mac);
      shop.pair({ address: '127.0.0.1', port: helper.port }); await until(() => shop.pairingView().pair.state === 'login', 'login'); helper.seen.login();
      await until(() => shop.pairingView().pair.error?.code === 'assistant_failed', 'the refusal'); shop.close(); helper.close();
    }
    helper = await assistant({ hostKey: mac.config.hostKey, home: mac.home }); shop = workshop(mac);
    shop.pair({ address: '127.0.0.1', port: helper.port }); await until(() => shop.pairingView().pair.state === 'login', 'login'); helper.seen.raw('x'.repeat(5000));
    await until(() => shop.pairingView().pair.error?.code === 'assistant_failed', 'an endless line is cut'); helper.close();
    shop.pair({ address: '127.0.0.1', port: helper.port }); await until(() => shop.pairingView().pair.error?.code === 'assistant_away', 'absent'); shop.close();
  } finally { mac.dispose(); }
});

test('the small server gives one file, once, to who has the code, and closes itself', async () => {
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'zaalis-assistant-')), file = path.join(folder, 'a.zip'); fs.writeFileSync(file, 'contenu');
  const open = [], make = (options) => { const server = new AssistantServer({ file, addresses: ['127.0.0.1'], ...options }); open.push(server); return server.start(); };
  try {
    let server = await make(); const [url] = server.urls, base = url.replace(/\/[^/]*$/, '');
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[A-Z2-9]{8}$/);
    for (const bad of ['/', '/AAAAAAAA', '/../package.json', '/api/config', '/' + 'A'.repeat(5000)]) assert.equal((await fetch(base + bad)).status, 404);
    assert.equal((await fetch(url, { method: 'POST', body: 'x' })).status, 405);
    assert.equal((await fetch(url, { method: 'HEAD' })).status, 200);
    const answer = await fetch(url.toLowerCase()); assert.equal(answer.headers.get('content-type'), 'application/zip'); assert.equal(await answer.text(), 'contenu');
    await until(() => server.sent, 'the end'); assert.equal((await fetch(url)).status, 410, 'only once');
    server.stop(); await assert.rejects(fetch(url));
    server = await make(); const wrong = server.urls[0].replace(/\/[^/]*$/, '/WRONG');
    for (let i = 0; i < 20; i++) await fetch(wrong); await until(() => server.closed, 'closed after 20 wrong codes');
    server = await make({ lifetime: 60 }); await until(() => server.closed, 'closed after its time');
    assert.deepEqual(new AssistantServer({ file, addresses: undefined }).addresses.filter((item) => !/^(10|172|192|169)\./.test(item)), [], 'never a public address');
  } finally { open.forEach((server) => server.stop()); fs.rmSync(folder, { recursive: true, force: true }); }
});

// The real Swift code of the assistant, where a Swift compiler is at hand.
const swiftc = process.env.ZAALIS_SWIFTC || (spawnSync('swiftc', ['--version']).status === 0 ? 'swiftc' : '');
test('the Swift side of the assistant and this PC agree', { skip: swiftc ? false : 'no Swift compiler here' }, async () => {
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'zaalis-swift-')), source = path.join(__dirname, '../native/mac-assistant');
  const program = path.join(folder, 'assistant'), key = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'k'.repeat(43)}`, hostKey = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'h'.repeat(43)}`;
  const built = spawnSync(swiftc, ['-parse-as-library', '-swift-version', '5', path.join(source, 'Sources/Pairing.swift'), path.join(source, 'Tests/stdio.swift'), '-o', program], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const keys = path.join(folder, '.ssh', 'authorized_keys');
  const open = async () => {
    const child = spawn(program, [keys]), state = { text: '', last: () => state.text.trim().split('\n').pop() }; child.stderr.on('data', (data) => { state.text += data; });
    const server = net.createServer((socket) => { socket.on('error', () => {}); socket.on('data', (data) => child.stdin.write(data)); child.stdout.on('data', (data) => socket.write(data)); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { child, state, say: (text) => child.stdin.write(text + '\n'), connect: (options = {}) => new MacPairing({ address: '127.0.0.1', port: server.address().port, key, name: 'PC de Zoé\u202e\n<b>', ...options }), close: () => { server.close(); child.kill(); } };
  };
  try {
    fs.mkdirSync(path.dirname(keys)); fs.writeFileSync(keys, 'ssh-ed25519 AAAAautre moi@maison', { mode: 0o644 });
    for (const time of [1, 2]) {
      const side = await open(), pairing = side.connect();
      await until(() => pairing.state === 'login', 'hello'); side.say(`!ready ${hostKey}`); await until(() => pairing.state === 'code' && /decision/.test(side.state.text), 'the code');
      assert.equal(side.state.last(), `decision PC de Zoéb|${pairing.code}`);
      assert.deepEqual([pairing.mac.user, pairing.mac.hostKey, pairing.mac.host], ['marie', hostKey, 'MacBook.local']);
      if (time === 1) assert.doesNotMatch(fs.readFileSync(keys, 'utf8'), /kkk/, 'nothing before the click');
      side.say('!allow'); await until(() => pairing.state === 'allowed', 'allowed'); side.close();
      assert.equal(fs.readFileSync(keys, 'utf8'), `ssh-ed25519 AAAAautre moi@maison\nrestrict ${key} zaalis\n`, 'the other keys stay, and no double');
      assert.equal(fs.statSync(keys).mode & 0o777, 0o600);
    }
    let side = await open(), pairing = side.connect(); await until(() => pairing.state === 'login', 'hello'); side.say(`!ready ${hostKey}`); await until(() => pairing.state === 'code', 'code'); side.say('!refuse'); await until(() => pairing.state === 'refused', 'refused'); side.close();
    // A key other than the promised one, or one that carries options.
    for (const [change, reason] of [[(p) => { p.key = key.replace('kkk', 'xxx'); }, 'commit'], [(p) => { p.key = `${key}\nssh-ed25519 AAAA`; }, 'bad_message']]) {
      side = await open(); pairing = side.connect(); await until(() => pairing.state === 'login', 'hello'); change(pairing);
      const answers = []; side.child.stdout.on('data', (data) => answers.push(String(data))); side.say(`!ready ${hostKey}`);
      await until(() => pairing.state === 'failed', reason); assert.match(answers.join(''), new RegExp(`"${reason}"`)); side.close();
    }
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});
