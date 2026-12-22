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
