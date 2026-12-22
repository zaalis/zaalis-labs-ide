'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { scanStaged } = require('../src/app/secret-scan');
const gitRoutes = require('../src/app/git-routes');

// Split so this file does not itself look like a leak.
const fakeKey = 'sk-ant-' + 'a'.repeat(40);

test('secret files and added keys are found, removals are not', () => {
  assert.deepEqual(scanStaged(['.env', 'a/.env.local', '.env.example', 'src/env.js', 'k.pem'], '').map((f) => f.file), ['.env', 'a/.env.local', 'k.pem']);
  assert.equal(scanStaged([], `+++ b/x.js\n+const k = "${fakeKey}";`)[0].file, 'x.js');
  assert.equal(scanStaged([], `+++ b/x.js\n-const k = "${fakeKey}";`).length, 0);
});

test('commit refuses a secret without touching the index, pull and fetch work', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-git-'));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
  const origin = path.join(base, 'origin.git'), one = path.join(base, 'one'), two = path.join(base, 'two');
  git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  for (const dir of [one, two]) {
    git(base, 'clone', '-q', origin, dir);
    git(dir, 'config', 'user.email', 't@zaalis.local'); git(dir, 'config', 'user.name', 'T');
    git(dir, 'config', 'commit.gpgsign', 'false');
    if (dir === one) {
      git(dir, 'checkout', '-q', '-b', 'main');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
      git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a'); git(dir, 'push', '-q', '-u', 'origin', 'main');
    }
  }

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: 'u' }; next(); });
  gitRoutes.register(app, { resolveBase: (root) => root, environment: () => process.env, githubToken: () => '' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const post = async (url, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...(await res.json()) };
  };
  try {
    fs.writeFileSync(path.join(one, 'config.js'), `module.exports = "${fakeKey}";\n`);
    const refused = await post('/api/git/commit', { root: one, message: 'oops' });
    assert.equal(refused.status, 409);
    assert.match(refused.error, /config\.js/);
    assert.equal(git(one, 'diff', '--cached', '--name-only').trim(), '', 'the index is left as it was');
    const forced = await post('/api/git/commit', { root: one, message: 'voulu', allowSecrets: true });
    assert.equal(forced.status, 200);
    git(one, 'push', '-q');

    assert.equal((await post('/api/git/fetch', { root: two })).status, 200);
    assert.equal((await post('/api/git/pull', { root: two })).status, 200);
    assert.ok(fs.existsSync(path.join(two, 'config.js')));
  } finally {
    server.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
