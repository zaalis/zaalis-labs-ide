'use strict';
// Step 2 of the Mac build: what is sent, the build, its log, the files back.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { fakeMac, posix } = require('./helpers/fake-mac');
const { ProjectFiles, sha256 } = require('../src/mac-build/project-files');
const { push } = require('../src/mac-build/transfer');
const { Build, outputFolder } = require('../src/mac-build/builder');
const { LogReader, cause, errorLine } = require('../src/mac-build/log');
const skip = posix ? false : 'the pretend Mac needs a POSIX system';
const KEY = 'essai-1234';

// A Git project with awkward names, open on "this PC".
function setup(files, { git = true, cpu } = {}) {
  const mac = fakeMac(cpu ? { cpu } : {}), root = path.join(mac.root, "projet de l'été");
  fs.mkdirSync(root);
  const put = (name, content, mode) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content, mode ? { mode } : {}); };
  for (const [name, content] of Object.entries(files)) put(name, content);
  const run = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'pipe' });
  if (git) { run('init', '-q'); run('add', '-A', '-f'); run('commit', '-qm', 'x'); }
  const project = new ProjectFiles(root, { scratch: path.join(mac.data, 'scratch') });
  const there = path.join(mac.home, 'ZaalisBuilds', KEY);
  const plan = (command, artifacts = 'made\t-\nsearch\t-\n') => async () => ({ snapshot: await project.snapshot(), plan: { script: `set -e\n${command}\n`, artifacts } });
  let next = 0;
  const build = (command, options = {}) => {
    const seen = { states: [], log: '', progress: [] };
    const made = new Build({ link: mac.link, mac: mac.record, key: KEY, id: `r${++next}`, root, limit: 60, pauses: [50, 50, 100], plan: command === null ? null : plan(command, options.artifacts),
      update: (values) => { if (values.state && seen.states.at(-1) !== values.state) seen.states.push(values.state); if (values.progress) seen.progress.push(values.progress); options.update?.(values, made); },
      onRestart: () => { seen.log = ''; }, onLog: (text) => { seen.log += text; options.onLog?.(text, made); }, ...options.build });
    return Object.assign(made, { seen });
  };
  return { mac, root, put, run, project, there, plan, build, dispose: mac.dispose };
}
const alive = (pid) => { try { process.kill(pid, 0); return !/^\S+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };

test('secrets, ignored files and links leaving the project stay on the PC', { skip }, async () => {
  const env = setup({ 'src/a.js': 'a', '.gitignore': 'ignored.txt\nnode_modules/\n', '.env': 'KEY=1', 'cert.p12': 'x', 'dev.mobileprovision': 'x', 'id_rsa': 'x' });
  try {
    env.put('ignored.txt', 'x'); env.put('nouveau é.txt', 'neuf'); env.put('node_modules/m/index.js', 'x'); env.put('dist-mac/old/App.dmg', 'x');
    env.put('config.js', `const k = "sk-ant-api03-${'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY'}"`);
    fs.symlinkSync('/etc/passwd', path.join(env.root, 'dehors')); fs.symlinkSync('../..', path.join(env.root, 'src', 'haut')); fs.symlinkSync('src/a.js', path.join(env.root, 'dedans'));
    fs.symlinkSync(env.mac.data, path.join(env.root, 'dossier'));
    const snapshot = await env.project.snapshot();
    assert.deepEqual(snapshot.files.map((file) => file.path), ['.gitignore', 'dedans', 'nouveau é.txt', 'src/a.js']);
    assert.deepEqual(snapshot.excluded.map((file) => file.path), ['.env', 'cert.p12', 'config.js', 'dehors', 'dev.mobileprovision', 'dossier', 'id_rsa', 'src/haut']);
    await env.mac.link.prepare(env.mac.record);
    await push(env.mac.link, env.mac.record, KEY, snapshot);
    assert.deepEqual(fs.readdirSync(env.there).sort(), ['.gitignore', 'dedans', 'nouveau é.txt', 'src']);
    assert.equal(fs.readlinkSync(path.join(env.there, 'dedans')), 'src/a.js');
  } finally { env.dispose(); }
});

test('only what changed is sent, deletions follow, and the caches of the Mac stay', { skip }, async () => {
  const names = ["l'élève/fichier avec espaces.txt", '$(touch pwned).txt', '-rf', 'x'.repeat(90) + '/' + 'é'.repeat(60) + '.txt', '"guillemets".txt', '*.txt'];
  const env = setup({ 'a.txt': 'un', 'b/c.txt': 'deux', ...Object.fromEntries(names.map((name) => [name, name])) });
  const send = async () => push(env.mac.link, env.mac.record, KEY, await env.project.snapshot());
  try {
    await env.mac.link.prepare(env.mac.record);
    assert.equal((await send()).sent, 2 + names.length);
    for (const name of names) assert.equal(fs.readFileSync(path.join(env.there, name), 'utf8'), name);
    assert.deepEqual(await send(), { sent: 0, deleted: 0, bytes: 0 });
    fs.mkdirSync(path.join(env.there, 'node_modules')); fs.writeFileSync(path.join(env.there, 'node_modules', 'cache'), 'x'); fs.writeFileSync(path.join(env.there, 'b', 'made.o'), 'x');
    env.put('a.txt', 'un bis'); fs.rmSync(path.join(env.root, 'b'), { recursive: true }); fs.rmSync(path.join(env.root, '-rf'));
    assert.deepEqual(await send(), { sent: 1, deleted: 2, bytes: 6 });
    assert.equal(fs.readFileSync(path.join(env.there, 'a.txt'), 'utf8'), 'un bis');
    assert.ok(!fs.existsSync(path.join(env.there, 'b', 'c.txt')) && !fs.existsSync(path.join(env.there, '-rf')));
    assert.ok(fs.existsSync(path.join(env.there, 'node_modules', 'cache')) && fs.existsSync(path.join(env.there, 'b', 'made.o')));
    // A file the build rewrote is repaired.
    fs.writeFileSync(path.join(env.there, 'a.txt'), 'abîmé');
    assert.equal((await send()).sent, 1);
    assert.ok(!fs.existsSync(path.join(env.mac.home, 'pwned')) && !fs.existsSync(path.join(env.there, 'pwned')));
  } finally { env.dispose(); }
});

test('CRLF of a Windows checkout and lost rights are put back', { skip }, async () => {
  const env = setup({ 'build.sh': '#!/bin/sh\necho ok\n', 'text.txt': 'a\nb\n', 'bin/tool': '#!/usr/bin/env node\n1\n', 'win.bat': 'a\r\n', 'keep.txt': 'a\r\nb\r\n' });
  try {
    for (const [name, text] of [['build.sh', '#!/bin/sh\r\necho ok\r\n'], ['text.txt', 'a\r\nb\r\n'], ['bin/tool', '#!/usr/bin/env node\r\n1\r\n']]) env.put(name, text, 0o644);
    await env.mac.link.prepare(env.mac.record);
    await push(env.mac.link, env.mac.record, KEY, await env.project.snapshot());
    const read = (name) => fs.readFileSync(path.join(env.there, name), 'utf8'), mode = (name) => fs.statSync(path.join(env.there, name)).mode & 0o100;
    assert.equal(read('build.sh'), '#!/bin/sh\necho ok\n'); assert.equal(read('text.txt'), 'a\nb\n'); assert.equal(read('win.bat'), 'a\r\n'); assert.equal(read('keep.txt'), 'a\r\nb\r\n');
    assert.ok(mode('build.sh') && mode('bin/tool') && !mode('text.txt'));
    assert.equal(fs.readFileSync(path.join(env.root, 'text.txt'), 'utf8'), 'a\r\nb\r\n', 'the project itself is not touched');
  } finally { env.dispose(); }
});

test('a folder without Git works, and gets no repository of ours', { skip }, async () => {
  const env = setup({ 'a.txt': 'a', '.gitignore': 'b.txt\n', 'b.txt': 'b' }, { git: false });
  try {
    assert.deepEqual((await env.project.snapshot()).files.map((file) => file.path), ['.gitignore', 'a.txt']);
    assert.ok(!fs.existsSync(path.join(env.root, '.git')));
  } finally { env.dispose(); }
});

test('a build brings back its files with their SHA-256', { skip }, async () => {
  const env = setup({ 'a.txt': 'a' });
  try {
    const build = env.build(`echo "avec l'accent é"; mkdir -p out/Mon\\ App.app/Contents; echo x > out/Mon\\ App.app/Contents/x; echo dmg > "out/Mon é.dmg"; echo pkg > "$ZAALIS_OUT/x.pkg"`);
    const result = await build.run();
    assert.equal(result.state, 'done', JSON.stringify(result) + build.seen.log);
    assert.deepEqual(build.seen.states, ['preparing', 'sending', 'starting', 'building', 'fetching']);
    assert.match(build.seen.log, /avec l'accent é/);
    assert.deepEqual(result.files.map((file) => file.name).sort(), ['Mon App.app.zip', 'Mon é.dmg', 'x.pkg']);
    assert.match(path.relative(env.root, result.output), /^dist-mac[/\\]\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d$/);
    for (const file of result.files) assert.equal(sha256(fs.readFileSync(path.join(result.output, file.name))), file.sha);
    assert.match(fs.readFileSync(path.join(result.output, 'SHA256SUMS.txt'), 'utf8'), /Mon é\.dmg/);
    assert.ok(env.mac.calls().some((line) => line.startsWith('caffeinate')), 'the Mac is kept awake');
    // The next build has a folder of its own, and dist-mac is not sent.
    assert.equal((await env.build('echo b > b.dmg').run()).files.length, 1);
    assert.ok(!fs.existsSync(path.join(env.there, 'dist-mac')));
  } finally { env.dispose(); }
});

test('the link is cut while sending, building and fetching: everything arrives', { skip }, async () => {
  const env = setup({ 'big.bin': Buffer.alloc(3e6, 7), 'a.txt': 'a' });
  try {
    for (const [command, cutAfter] of [['hashes', 5], ['extract', 5], ['start', 5], ['follow', 40], ['fetch', 1e6]]) {
      env.mac.set({ cutCommand: ` ${command} `, cutAfter, cuts: 2 });
      const build = env.build('for i in 1 2 3 4 5 6; do echo "ligne $i é"; sleep 0.2; done; head -c 3000000 /dev/zero | tr "\\0" "x" > "$ZAALIS_OUT/gros.dmg"');
      const result = await build.run();
      assert.equal(result.state, 'done', `${command} ${JSON.stringify(result)}`);
      assert.equal(result.files[0].size, 3000000);
      assert.equal(build.seen.log, [1, 2, 3, 4, 5, 6].map((i) => `ligne ${i} é\n`).join(''), command);
      assert.deepEqual(fs.readdirSync(result.output).sort(), ['SHA256SUMS.txt', 'gros.dmg']);
    }
  } finally { env.dispose(); }
});

test('a build goes on while Zaalis is closed, and is found again', { skip }, async () => {
  const env = setup({ 'a.txt': 'a' });
  try {
    const first = env.build('echo debut; sleep 1.5; echo fin; echo x > x.dmg');
    const running = first.run();
    while (!first.seen.log.includes('debut')) await new Promise((resolve) => setTimeout(resolve, 30));
    first.detach();
    assert.deepEqual(await running, { state: 'detached', launched: true });
    const again = env.build(null, { build: { id: first.id } });
    const result = await again.resume();
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.equal(again.seen.log, 'debut\nfin\n');
    // A Mac that restarted has no build left.
    fs.rmSync(path.join(env.mac.home, 'ZaalisBuilds', '.zaalis', KEY, 'runs', first.id, 'done'));
    assert.equal((await env.build(null, { build: { id: first.id } }).resume()).code, 'build_lost');
    assert.equal((await env.build(null, { build: { id: 'inconnu' } }).resume()).code, 'build_lost');
  } finally { env.dispose(); }
});

test('« Arrêter » ends the build and everything it started', { skip }, async () => {
  const env = setup({ 'a.txt': 'a' });
  try {
    const build = env.build('sleep 300 & echo "pid $!"; (setsid sleep 301 & echo "pid $!"; wait); wait', { onLog: (_text, made) => { if ((made.seen.log.match(/pid/g) || []).length === 2) made.stop(); } });
    const result = await build.run();
    assert.deepEqual([result.state, result.cleanStop], ['stopped', true]);
    const pids = [...build.seen.log.matchAll(/pid (\d+)/g)].map((match) => Number(match[1]));
    assert.equal(pids.length, 2);
    for (const pid of pids) assert.ok(!alive(pid), `process ${pid} survived`);
    assert.equal((await env.build('echo ok > a.dmg').run()).state, 'done', 'the Mac is free again');
  } finally { env.dispose(); }
});

test('a build that hangs is stopped, one build runs at a time', { skip }, async () => {
  const env = setup({ 'a.txt': 'a' });
  try {
    const slow = env.build('sleep 100', { build: { limit: 2 } }), waiting = slow.run();
    while (slow.seen.states.at(-1) !== 'building') await new Promise((resolve) => setTimeout(resolve, 30));
    const second = env.build('echo ok > a.dmg');
    const [first, next] = await Promise.all([waiting, second.run()]);
    assert.equal(first.code, 'timeout');
    assert.equal(next.state, 'done');
    assert.ok(second.seen.states.includes('waiting'));
  } finally { env.dispose(); }
});

test('failures are explained by their useful line', { skip }, async () => {
  const env = setup({ 'a.txt': 'a' });
  const outcome = async (command) => (await env.build(command).run());
  try {
    const failed = await outcome('echo "src/main.rs:3:5: error: mismatched types"; echo "error: could not compile"; exit 2');
    assert.deepEqual([failed.code, failed.error, failed.detail], ['build_failed', 'src/main.rs:3:5: error: mismatched types', 'code 2']);
    assert.equal((await outcome('true')).code, 'no_artifact');
    assert.equal((await outcome('echo "write: No space left on device" >&2; exit 1')).code, 'disk_full');
    assert.equal((await outcome('echo "You have not agreed to the Xcode license agreements"; exit 69')).code, 'xcode_license');
    assert.equal((await outcome('echo "App: errSecInternalComponent"; exit 1')).code, 'keychain_locked');
    assert.equal((await outcome('cargo-absent')).code, 'build_failed');
    env.mac.set({ hostKey: require('./helpers/fake-mac').newHostKey() });
    const blocked = env.build('echo x > x.dmg'), before = Date.now();
    assert.equal((await blocked.run()).code, 'fingerprint_changed');
    assert.ok(Date.now() - before < 5000, 'a changed key is not retried');
  } finally { env.dispose(); }
});

test('the project changes while it is sent: one coherent state arrives', { skip }, async () => {
  const env = setup({ 'a.txt': 'avant', 'b.txt': 'b' });
  try {
    let done = false;
    const build = env.build('cat a.txt; echo x > x.dmg');
    const plan = build.plan;
    build.plan = async () => { const value = await plan(); if (!done) { done = true; env.put('a.txt', 'après'); } return value; };
    assert.equal((await build.run()).state, 'done');
    assert.match(build.seen.log, /après/);
    assert.deepEqual(build.seen.states.slice(0, 4), ['preparing', 'sending', 'preparing', 'sending']);
  } finally { env.dispose(); }
});

test('dist-mac cannot lead outside the project', { skip }, () => {
  const env = setup({ 'a.txt': 'a' });
  try {
    fs.symlinkSync(env.mac.data, path.join(env.root, 'dist-mac'));
    assert.throws(() => outputFolder(env.root), { code: 'bad_output' });
  } finally { env.dispose(); }
});

test('the log hides secrets even when they are cut in two', () => {
  let text = '';
  const reader = new LogReader({ onText: (part) => { text += part; } });
  const key = 'sk-ant-api03-' + 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY';
  for (const part of ['\u001b[31mclé ' + key.slice(0, 20), key.slice(20) + '\nAPI_TOKEN=abcdefghijklmnop\n', '10%\r50%\r100%\n-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----\nfin é']) for (const byte of Buffer.from(part)) reader.push(Buffer.from([byte]));
  reader.end();
  assert.ok(!text.includes('aB3dE5') && !text.includes('abcdefghijklmnop') && !text.includes('MIIabc'), text);
  assert.match(text, /^clé .*\n.*\n100%\n\[secret masqué\]\nfin é\n$/);
  assert.equal(cause(['error: can\'t find crate for `std`']), 'rust_target_missing');
  assert.equal(errorLine(['warning: x', '0 errors', 'ld: symbol(s) not found', 'done']), 'ld: symbol(s) not found');
});
