'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const update = require('../src/app/update-routes');

const EXT = { win32: 'zaalis-setup.exe', darwin: 'zaalis-macos-arm64.dmg' }[process.platform] || 'zaalis-linux-x64.deb';
const URL_OK = `https://github.com/zaalis/zaalis-labs-ide/releases/download/v9.9.9/${EXT}`;
const content = Buffer.from('faux installateur');
const digest = 'sha256:' + crypto.createHash('sha256').update(content).digest('hex');
const api = (value) => async () => ({ ok: true, json: async () => ({ assets: [{ name: EXT, digest: value }] }) });

test('only a file of our own releases with a fingerprint is accepted', async () => {
  for (const url of ['https://github.com/autre/depot/releases/download/v1/zaalis-setup.exe', 'https://evil.example/zaalis-setup.exe',
    'http://github.com/zaalis/zaalis-labs-ide/releases/download/v1/a.exe', 'https://github.com/zaalis/zaalis-labs-ide/raw/main/a.exe', '']) {
    await assert.rejects(update.officialAsset(url, api(digest)), /non autorisee/, url);
  }
  await assert.rejects(update.officialAsset(URL_OK, api(undefined)), /empreinte/);
  assert.equal((await update.officialAsset(URL_OK, api(digest))).sha256, digest.slice(7));
});

test('a modified download is deleted and can never be installed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-update-test-'));
  let served = Buffer.from('fichier piégé');
  const app = express(); app.use(express.json());
  update.register(app, { appDir: dir, dataDir: dir, updateDir: dir, version: '1.0.0', stopEngine: () => {}, fetchImpl: api(digest),
    download: async (_url, dest) => fs.writeFileSync(dest, served) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body = {}) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const settle = async () => { for (;;) { const p = await (await fetch(`${base}/api/update/progress`)).json(); if (p.progress === 100 || p.progress < 0) return p; await new Promise((r) => setTimeout(r, 20)); } };
  try {
    assert.equal((await post('/api/update/install')).status, 409, 'nothing downloaded');
    assert.equal((await post('/api/update/download', { url: URL_OK })).status, 200);
    const bad = await settle();
    assert.equal(bad.progress, -1); assert.match(bad.error, /SHA-256/);
    assert.equal((await post('/api/update/install')).status, 409);

    served = content;
    await post('/api/update/download', { url: URL_OK });
    const good = await settle();
    assert.equal(good.progress, 100);
    fs.writeFileSync(good.dest, 'remplacé après la vérification');
    const swapped = await post('/api/update/install');
    assert.equal(swapped.status, 409); assert.match((await swapped.json()).error, /changé/);
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
