'use strict';
// The list of routes is a contract with the interface, the CLI, the phone and
// the companion apps. A route added or removed on purpose:
//   UPDATE_ROUTES=1 node --test test/route-inventory.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const expectedFile = path.join(__dirname, 'fixtures', 'routes.txt');

test('the server exposes exactly the known routes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-routes-')), out = path.join(dir, 'routes.txt');
  const run = spawnSync(process.execPath, ['-r', './test/fixtures/list-routes.js', 'src/app/server.js'], { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 30000, windowsHide: true,
    env: { ...process.env, ZAALIS_ROUTES_OUT: out, ZAALIS_DATA_DIR: path.join(dir, 'data'), ZAALIS_PORT: '31991', ZAALIS_RUST_CORE: 'off' } });
  assert.ok(fs.existsSync(out), run.stderr);
  // Regular-expression routes answer every HTTP verb, a list Node changes.
  const routes = [...new Set(fs.readFileSync(out, 'utf8').trim().split('\n').map((line) => line.replace(/^\S+ (?=\/\^)/, 'ALL ')))].filter((line) => !line.startsWith('USE'));
  // What stands before the session guard answers without a session.
  if (process.env.UPDATE_ROUTES) fs.writeFileSync(expectedFile, routes.sort().join('\n') + '\n');
  assert.deepEqual(routes.sort(), fs.readFileSync(expectedFile, 'utf8').trim().split(/\r?\n/));
});

// A route once disappeared while the interface still called it: every Ollama
// installation failed. Addresses built from pieces (`/api/x/${id}`) are compared
// up to the first piece. interface/glyphes talks to its own server.
test('every address the interface, the phone and the CLI call exists', () => {
  const root = path.join(__dirname, '..'), files = [];
  const walk = (dir) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, entry.name); if (entry.isDirectory()) { if (!['vendor', 'glyphes'].includes(entry.name)) walk(full); } else if (/\.(?:js|html)$/.test(entry.name)) files.push(full); } };
  walk(path.join(root, 'interface')); walk(path.join(root, 'src', 'cli')); files.push(path.join(root, 'src', 'app', 'cli.js'));
  const known = fs.readFileSync(expectedFile, 'utf8').trim().split(/\r?\n/).filter((line) => /^\S+ \/api/.test(line)).map((line) => line.split(' ')[1].split('/').slice(1));
  const exists = (address) => { const open = /[$/-]$/.test(address), parts = address.replace(/\/?\$?$/, '').split('/').slice(1); return known.some((route) => (open ? route.length >= parts.length : route.length === parts.length) && parts.every((part, i) => route[i] === part || route[i].startsWith(':') || (part.endsWith('-') && i === parts.length - 1 && route[i].startsWith(part)))); };
  const missing = new Set();
  for (const file of files) for (const [, address] of fs.readFileSync(file, 'utf8').matchAll(/['"`](\/api\/[\w./-]*\$?)/g)) if (!exists(address)) missing.add(`${path.relative(root, file)} ${address}`);
  assert.deepEqual([...missing], []);
});
