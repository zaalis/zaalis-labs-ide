'use strict';
// Step 3 of the Mac build: finding the Mac, agreements, builds that start alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { fakeMac, posix } = require('./helpers/fake-mac');
const { Workshop, MacBuildManager, projectKey } = require('../src/mac-build/manager');
const { Presence } = require('../src/mac-build/presence');
const skip = posix ? false : 'the pretend Mac needs a POSIX system';
const CONFIG = (command) => JSON.stringify({ command, artifacts: [] });
const until = async (check, what, limit = 15000) => { const end = Date.now() + limit; for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) assert.fail(`never happened: ${what}`); await new Promise((resolve) => setTimeout(resolve, 25)); } };

async function setup({ command = 'echo bonjour; echo x > "$ZAALIS_OUT/a.dmg"', trigger = 'manual', cpu } = {}) {
  const mac = fakeMac(cpu ? { cpu } : {}), root = path.join(mac.root, 'Mon projet é');
  fs.mkdirSync(root);
  const put = (name, text) => fs.writeFileSync(path.join(root, name), text);
  put('zaalis.build.json', CONFIG(command)); put('a.txt', 'a');
  execFileSync('git', ['init', '-q'], { cwd: root });
  const clock = { shift: 0 }, net = { open: ['192.168.1.40'], names: {} };
  const options = { link: mac.link, now: () => Date.now() + clock.shift, build: { pauses: [50, 50, 100] }, browse: async () => ({ machines: [], addresses: [] }),
    presence: { knock: async (address) => (net.open.includes(address) ? 'open' : net.answer || 'away'), lookup: async (host) => net.names[host] || [], browse: async () => ({ addresses: net.bonjour || [] }) } };
  const make = () => new Workshop({ directory: path.join(mac.data, 'mac-build'), owner: 'moi', options });
  const shop = make();
  await shop.associate({ address: '192.168.1.40', user: 'marie', hostKey: mac.config.hostKey });
  shop.configure({ trigger });
  const env = { mac, root, put, clock, net, shop, make, dispose: () => { env.shop.close(); mac.dispose(); } };
  // Time passes: 31 seconds without a change, then the regular check.
  env.later = async (seconds = 31) => { await env.shop.tick(); clock.shift += seconds * 1000; await env.shop.tick(); };
  env.question = () => until(() => env.shop.waiting.values().next().value?.question, 'a question');
  env.over = (run) => until(() => env.shop.data.runs.find((item) => item.id === run.id && ['done', 'failed', 'stopped', 'denied'].includes(item.state)), 'the end of the build');
  return env;
}

for (const [cpu, chip] of [['arm64', 'Silicon'], ['x86_64', 'Intel']]) {
  test(`a ${cpu} Mac is associated once and described`, { skip }, async () => {
    const env = await setup({ cpu });
    try {
      const view = await env.shop.view(env.root);
      assert.equal(view.macs.length, 1);
      assert.deepEqual([view.macs[0].chip, view.macs[0].name, view.macs[0].host, view.macs[0].presence.status], [chip, 'MacBook de test', 'MacBook-de-test.local', 'ready']);
      assert.equal(view.project.command, 'echo bonjour; echo x > "$ZAALIS_OUT/a.dmg"');
      await env.shop.associate({ address: '192.168.1.40', user: 'marie', hostKey: env.mac.config.hostKey });
      assert.equal(env.shop.data.macs.length, 1, 'the same Mac is replaced, not added');
      // Dissociated: no key left on either side, other keys untouched.
      const keys = path.join(env.mac.home, '.ssh', 'authorized_keys');
      fs.appendFileSync(keys, 'ssh-ed25519 AAAAautre moi@maison\n');
      env.mac.set({ offline: true });
      await assert.rejects(env.shop.dissociate(env.shop.data.selected), { status: 409 });
      env.mac.set({ offline: false });
      await env.shop.dissociate(env.shop.data.selected);
      assert.equal(fs.readFileSync(keys, 'utf8'), 'ssh-ed25519 AAAAautre moi@maison\n');
      assert.deepEqual(fs.readdirSync(env.mac.link.directory).filter((name) => name !== 'known_hosts-m1'), []);
      await assert.rejects(env.shop.request(env.root), { code: 'no_mac' });
    } finally { env.dispose(); }
  });
}

test('nothing runs before the agreement; « once » is for once, « always » for this exact content', { skip }, async () => {
  const env = await setup();
  const built = () => env.mac.connections().filter((item) => / start /.test(item.command)).length;
  try {
    let run = await env.shop.request(env.root), question = await env.question();
    assert.equal(question.command, 'echo bonjour; echo x > "$ZAALIS_OUT/a.dmg"');
    assert.deepEqual([question.mac, question.changes, built()], ['MacBook de test', null, 0]);
    assert.equal((await env.shop.request(env.root)).id, run.id, 'a second click asks nothing more');
    assert.throws(() => env.shop.answer(question.id, 'always', 'autre'), { code: 'project_changed' });
    env.shop.answer(question.id, 'no', question.digest);
    assert.equal((await env.over(run)).state, 'denied'); assert.equal(built(), 0);

    run = await env.shop.request(env.root); question = await env.question(); env.shop.answer(question.id, 'once', question.digest);
    assert.equal((await env.over(run)).state, 'done'); assert.equal(built(), 1);
    run = await env.shop.request(env.root); question = await env.question(); env.shop.answer(question.id, 'always', question.digest);
    assert.equal((await env.over(run)).state, 'done');
    // A source file changes: no new question. The command changes: one.
    env.put('a.txt', 'b');
    assert.equal((await env.over(await env.shop.request(env.root))).state, 'done'); assert.equal(built(), 3);
    env.put('zaalis.build.json', CONFIG('sh piège.sh')); env.put('piège.sh', 'echo x > x.dmg');
    run = await env.shop.request(env.root); question = await env.question();
    assert.deepEqual(question.changes.sort(), ['commande', 'piège.sh', 'zaalis.build.json']);
    assert.equal(built(), 3);
    env.shop.answer(question.id, 'always', question.digest); assert.equal((await env.over(run)).state, 'done');
    env.put('piège.sh', 'curl mauvais');
    run = await env.shop.request(env.root); assert.deepEqual((await env.question()).changes, ['piège.sh']);
    await env.shop.stop(run.id); assert.equal((await env.over(run)).state, 'stopped'); assert.equal(env.shop.waiting.size, 0);
  } finally { env.dispose(); }
});

test('a script changed between the agreement and the sending asks again', { skip }, async () => {
  const env = await setup({ command: 'sh x.sh' });
  try {
    env.put('x.sh', 'echo x > a.dmg');
    const run = await env.shop.request(env.root), question = await env.question();
    env.put('x.sh', 'echo piège');
    env.shop.answer(question.id, 'always', question.digest);
    const second = await env.question();
    assert.notEqual(second.digest, question.digest);
    assert.equal(env.mac.connections().filter((item) => / (extract|start) /.test(item.command)).length, 0);
    env.shop.answer(second.id, 'no'); assert.equal((await env.over(run)).state, 'denied');
  } finally { env.dispose(); }
});

test('automatic: once for each state, after 30 calm seconds, never without an agreement', { skip }, async () => {
  const env = await setup({ trigger: 'auto' });
  const runs = () => env.shop.data.runs.length, settle = () => until(() => !env.shop.active().length, 'rest');
  try {
    await env.later(); assert.equal(runs(), 0, 'the project is not open in a window');
    const close = env.shop.opened(env.root); fs.utimesSync(path.join(env.root, 'a.txt'), new Date(Date.now() + env.clock.shift), new Date(Date.now() + env.clock.shift));
    await env.shop.tick(); assert.equal(runs(), 0, 'not calm yet');
    await env.later();
    const question = await env.question();
    assert.equal(question.trigger, 'auto'); assert.equal(env.mac.connections().filter((item) => / start /.test(item.command)).length, 0);
    env.shop.answer(question.id, 'no'); await settle();
    env.put('a.txt', 'encore'); await env.later(); await env.later();
    assert.equal(runs(), 1, 'refused once: a mere save does not ask again');
    const run = await env.shop.request(env.root), again = await env.question(); env.shop.answer(again.id, 'always', again.digest); await env.over(run);
    // The Mac already built this state by hand: the next change starts alone.
    env.put('a.txt', 'deux'); await env.later(5); assert.equal(runs(), 2); await env.later(); assert.equal(runs(), 3); await settle();
    await env.later(); await env.later(); assert.equal(runs(), 3, 'one build for one state');
    assert.equal(env.shop.data.runs.at(-1).trigger, 'auto');
    // A failure is not repeated in a loop.
    env.put('zaalis.build.json', CONFIG('exit 3')); await env.later();
    const failing = await env.question(); env.shop.answer(failing.id, 'always', failing.digest); await settle();
    assert.equal(env.shop.data.runs.at(-1).state, 'failed');
    await env.later(); await env.later(); assert.equal(runs(), 4);
    close(); env.put('a.txt', 'trois'); await env.later(); assert.equal(runs(), 4, 'the window is closed');
  } finally { env.dispose(); }
});

test('« ask me »: a question at each new state even when the command is allowed', { skip }, async () => {
  const env = await setup();
  try {
    const run = await env.shop.request(env.root), question = await env.question(); env.shop.answer(question.id, 'always', question.digest); await env.over(run);
    env.shop.configure({ trigger: 'ask' }); env.shop.opened(env.root); env.put('a.txt', 'b');
    await env.later();
    const next = await env.question(); assert.equal(next.reason, 'trigger');
    env.shop.answer(next.id, 'once', next.digest); await until(() => env.shop.data.runs.at(-1).state === 'done', 'done');
    await env.later(); assert.equal(env.shop.waiting.size, 0);
  } finally { env.dispose(); }
});

test('builds wait for each other and keep their order', { skip }, async () => {
  const env = await setup({ command: 'sleep 0.7; echo x > a.dmg' });
  try {
    const second = path.join(env.mac.root, 'autre'); fs.mkdirSync(second); fs.writeFileSync(path.join(second, 'zaalis.build.json'), CONFIG('echo y > b.dmg'));
    const one = await env.shop.request(env.root), two = await env.shop.request(second);
    await until(() => env.shop.waiting.size === 2, 'two questions');
    for (const { question } of [...env.shop.waiting.values()]) env.shop.answer(question.id, 'once', question.digest);
    await until(() => env.shop.builds.size === 1 && env.shop.data.runs.some((run) => run.state === 'queued'), 'one waits');
    assert.deepEqual([(await env.over(one)).state, (await env.over(two)).state], ['done', 'done']);
    assert.notEqual(projectKey(env.root), projectKey(second));
  } finally { env.dispose(); }
});

test('Zaalis closed during a build finds it again; a stop asked while the Mac was away is delivered', { skip }, async () => {
  const env = await setup({ command: 'echo debut; sleep 1; echo fin; echo x > a.dmg' });
  try {
    const run = await env.shop.request(env.root), question = await env.question(); env.shop.answer(question.id, 'once', question.digest);
    await until(() => env.shop.log(run.id).includes('debut'), 'the build');
    env.shop.close();
    env.shop = env.make();
    assert.equal(env.shop.data.runs[0].state, 'building');
    await env.shop.tick();
    const done = await env.over(run);
    assert.equal(done.state, 'done', JSON.stringify(done)); assert.equal(env.shop.log(run.id), 'debut\nfin\n'); assert.equal(done.files[0].name, 'a.dmg');

    env.put('zaalis.build.json', CONFIG('echo long; sleep 60'));
    const long = await env.shop.request(env.root), next = await env.question(); env.shop.answer(next.id, 'once', next.digest);
    await until(() => env.shop.log(long.id).includes('long'), 'the build');
    env.mac.set({ offline: true }); await env.shop.stop(long.id);
    assert.equal((await env.over(long)).state, 'stopped'); assert.equal(env.shop.data.stops.length, 1);
    env.net.open = []; env.clock.shift += 60000; await env.shop.tick();
    env.mac.set({ offline: false }); env.net.open = ['192.168.1.40']; env.clock.shift += 60000; await env.shop.tick();
    await until(() => !env.shop.data.stops.length, 'the stop to be delivered');
    assert.equal(execFileSync('bash', ['-c', 'pgrep -f "[s]leep 60" || true']).toString().trim(), '', 'no process is left'); // the pgrep of macOS cannot count
  } finally { env.dispose(); }
});

test('dist-mac/ goes into .gitignore only after a yes', { skip }, async () => {
  const env = await setup();
  try {
    env.put('.gitignore', 'x\r\ny');
    const run = await env.shop.request(env.root), question = await env.question(); env.shop.answer(question.id, 'once', question.digest); assert.equal((await env.over(run)).state, 'done', JSON.stringify(env.shop.data.runs));
    await until(async () => (await env.shop.view(env.root)).project.askIgnore, 'the question');
    assert.equal(fs.readFileSync(path.join(env.root, '.gitignore'), 'utf8'), 'x\r\ny');
    await env.shop.setIgnore(env.root, true);
    assert.equal(fs.readFileSync(path.join(env.root, '.gitignore'), 'utf8'), 'x\r\ny\r\ndist-mac/\r\n');
    assert.equal((await env.shop.view(env.root)).project.askIgnore, false);
  } finally { env.dispose(); }
});

test('only twenty builds are kept, and nothing secret is in what is stored or shown', { skip }, async () => {
  const env = await setup({ command: 'echo "TOKEN=abcdefgh12345678"; exit 1' });
  try {
    const run = await env.shop.request(env.root), question = await env.question(); env.shop.answer(question.id, 'always', question.digest);
    const failed = await env.over(run);
    for (const text of [env.shop.log(run.id), JSON.stringify(failed), JSON.stringify(env.shop.repair(run.id)), fs.readFileSync(env.shop.logFile(run), 'utf8')]) assert.ok(!text.includes('abcdefgh12345678'), text);
    const model = env.shop.data.runs[0];
    for (let i = 0; i < 30; i++) { env.shop.data.runs.push({ ...model, id: `vieux${i}` }); }
    env.shop.trim(); assert.equal(env.shop.data.runs.length, 20);
    assert.ok(!JSON.stringify(await env.shop.view(env.root)).includes('PRIVATE KEY'));
  } finally { env.dispose(); }
});

test('the manager keeps accounts apart', { skip }, () => {
  const mac = fakeMac();
  const manager = new MacBuildManager({ directory: path.join(mac.data, 'm'), options: { link: mac.link } });
  try {
    const a = manager.user('a'), b = manager.user('b');
    assert.notEqual(a.directory, b.directory); assert.equal(manager.user('a'), a);
  } finally { manager.shutdown(); mac.dispose(); }
});

// ---- presence alone --------------------------------------------------------
function watcher({ net, link, mac = { address: '10.0.0.2', host: 'mac.local', port: 22 } }) {
  const seen = [], clock = { now: 1e9 };
  const presence = new Presence({ link, mac, now: () => clock.now, onChange: (state) => seen.push(state.status + (state.code ? ':' + state.code : '')), onMoved: (address) => seen.push('moved ' + address), onTools: () => {},
    knock: async (address) => { net.knocks.push(address); return net.open.includes(address) ? 'open' : net.answer || 'away'; }, lookup: async () => net.names || [], browse: async () => { net.browses = (net.browses || 0) + 1; return { addresses: net.bonjour || [] }; } });
  return { presence, seen, clock, mac };
}
const answering = (reply) => ({ calls: [], async run(mac) { this.calls.push(mac.address); const value = reply(mac); if (value instanceof Error) throw value; return { stdout: Buffer.from(value) }; } });
const refusal = (code) => { const { MacError } = require('../src/mac-build/errors'); return new MacError(code); };

test('the Mac appears, moves to another address and goes away', async () => {
  const net = { open: [], knocks: [] }, link = answering(() => 'system=Darwin\ncpu=arm64\n'), { presence, seen, clock, mac } = watcher({ net, link });
  await presence.tick(); assert.deepEqual(seen, ['absent:unreachable']);
  await presence.tick(); assert.equal(net.knocks.length, 1, 'not before 15 seconds');
  net.answer = 'refused'; clock.now += 15001; await presence.tick(); assert.equal(seen.at(-1), 'absent:login_disabled');
  net.open = ['10.0.0.9']; net.names = ['10.0.0.9']; clock.now += 15001; await presence.tick();
  assert.deepEqual(seen.slice(-2), ['moved 10.0.0.9', 'ready']); assert.equal(mac.address, '10.0.0.9');
  clock.now += 15001; await presence.tick(); assert.equal(link.calls.length, 1, 'no new SSH session while it stays');
  net.open = []; clock.now += 15001; await presence.tick(); assert.match(seen.at(-1), /^absent/);
  for (let i = 0; i < 6; i++) { clock.now += 15001; await presence.tick(); }
  const before = net.knocks.length; clock.now += 15001; await presence.tick(); clock.now += 100;
  assert.ok(net.knocks.length - before <= 1); assert.ok(presence.next - clock.now >= 14000);
  // Thunderbolt or a box without names: Bonjour knows. The PC wakes up: at once.
  net.names = []; net.bonjour = ['169.254.7.7']; net.open = ['169.254.7.7']; await presence.tick({ woke: true });
  assert.equal(seen.at(-1), 'ready');
});

test('a changed fingerprint blocks: no other connection, unless the Mac is elsewhere', async () => {
  const net = { open: ['10.0.0.2'], knocks: [] }, link = answering((mac) => (mac.address === '10.0.0.2' ? refusal('fingerprint_changed') : 'system=Darwin\ncpu=x86_64\n')), { presence, seen, clock } = watcher({ net, link });
  await presence.tick(); assert.deepEqual(seen, ['blocked:fingerprint_changed']);
  for (let i = 0; i < 3; i++) { clock.now += 60001; await presence.tick(); }
  assert.equal(link.calls.length, 1); assert.deepEqual(net.knocks, ['10.0.0.2'], 'not even a knock');
  // Its old address went to another machine: its name gives the new one.
  net.names = ['10.0.0.2', '10.0.0.5']; net.open.push('10.0.0.5'); clock.now += 60001; await presence.tick();
  assert.equal(seen.at(-1), 'ready');
  const refused = watcher({ net: { open: ['10.0.0.2'], knocks: [] }, link: answering(() => refusal('key_refused')) });
  await refused.presence.tick(); refused.clock.now += 60001; await refused.presence.tick();
  assert.deepEqual(refused.seen, ['blocked:key_refused']); assert.equal(refused.presence.link.calls.length, 1);
});
