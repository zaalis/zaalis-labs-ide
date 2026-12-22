'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { loadInstallSecret, defaultProtector, PREFIX } = require('../src/services/install-secret');

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-secret-'));
const fake = { protect: (b) => Buffer.from(b.map((x) => x ^ 0x5a)), unprotect: (b) => Buffer.from(b.map((x) => x ^ 0x5a)) };

test('an existing secret keeps its value when it becomes protected', () => {
  const file = path.join(folder(), 'secret');
  fs.writeFileSync(file, 'ancien-secret');
  assert.equal(loadInstallSecret(file, { protector: fake }), 'ancien-secret');
  const stored = fs.readFileSync(file, 'utf8');
  assert.ok(stored.startsWith(PREFIX) && !stored.includes('ancien-secret'));
  assert.equal(loadInstallSecret(file, { protector: fake }), 'ancien-secret');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['secret'], 'no readable copy is left');
});

test('a failing protection never loses the secret', () => {
  const file = path.join(folder(), 'secret'), notes = [];
  fs.writeFileSync(file, 'ancien-secret');
  const broken = { protect: () => { throw new Error('bloqué'); } };
  const lying = { protect: () => Buffer.from('x'), unprotect: () => Buffer.from('autre') };
  for (const protector of [broken, lying]) {
    assert.equal(loadInstallSecret(file, { protector, report: (code) => notes.push(code) }), 'ancien-secret');
    assert.equal(fs.readFileSync(file, 'utf8'), 'ancien-secret');
  }
  assert.deepEqual(notes, ['secret_not_protected', 'secret_not_protected']);
});

test('a temporary DPAPI failure stops, a definitive one keeps the old file aside', () => {
  const file = path.join(folder(), 'secret');
  fs.writeFileSync(file, 'v'); loadInstallSecret(file, { protector: fake });
  const before = fs.readFileSync(file, 'utf8');
  const down = { ...fake, unprotect: () => { throw new Error('PowerShell absent'); } };
  assert.throws(() => loadInstallSecret(file, { protector: down }), /rien n’a été modifié/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  let lost = true;
  const other = { ...fake, unprotect: (b) => { if (lost) { lost = false; throw Object.assign(new Error('autre compte'), { unreadable: true }); } return fake.unprotect(b); } };
  assert.notEqual(loadInstallSecret(file, { protector: other }), 'v');
  const aside = fs.readdirSync(path.dirname(file)).find((name) => name.startsWith('secret.illisible-'));
  assert.equal(fs.readFileSync(path.join(path.dirname(file), aside), 'utf8'), before);
});

test('a self-contained folder keeps a movable secret', () => {
  assert.equal(defaultProtector({ ZAALIS_DATA_DIR: 'x' }, 'win32'), null);
  assert.equal(defaultProtector({}, 'linux'), null);
  assert.ok(defaultProtector({}, 'win32'));
});

test('real DPAPI: keys saved before the migration are still readable after', { skip: process.platform !== 'win32' }, async () => {
  const data = folder(), port = 31987, base = `http://127.0.0.1:${port}`;
  const start = async (extra) => {
    const child = spawn(process.execPath, ['src/app/server.js'], { cwd: path.join(__dirname, '..'), stdio: 'ignore', windowsHide: true,
      env: { ...process.env, ZAALIS_PORT: String(port), ZAALIS_DATA_DIR: data, ZAALIS_RUST_CORE: 'off', ...extra } });
    for (let i = 0; i < 200; i++) { try { if ((await fetch(base)).ok) return child; } catch {} await new Promise((r) => setTimeout(r, 50)); }
    child.kill(); throw new Error('server did not start');
  };
  const stop = (child) => new Promise((resolve) => { child.once('exit', resolve); child.kill(); });
  const send = (method, body, cookie) => ({ method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });

  let child = await start({});
  const signup = await fetch(`${base}/api/auth/register`, send('POST', { email: 'a@example.test', password: 'abcdefg1' }));
  const cookie = signup.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${base}/api/keys`, send('PUT', { keys: { mistral: 'cle-de-test-9876' } }, cookie))).status, 200);
  await stop(child);
  const plain = fs.readFileSync(path.join(data, 'secret'), 'utf8');

  child = await start({ ZAALIS_PROTECT_SECRET: '1' });
  try {
    const stored = fs.readFileSync(path.join(data, 'secret'), 'utf8');
    assert.ok(stored.startsWith(PREFIX) && !stored.includes(plain));
    const keys = await (await fetch(`${base}/api/keys`, { headers: { cookie } })).json();
    assert.match(JSON.stringify(keys), /9876/, 'same session, same key');
  } finally { await stop(child); fs.rmSync(data, { recursive: true, force: true }); }
});
