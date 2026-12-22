'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DockerBackend } = require('../src/laboratory/vm-backends');
const { VmManager } = require('../src/laboratory/vm-manager');

test('a container starts without the default Linux capabilities', async () => {
  const calls = [];
  const backend = new DockerBackend(null, { run: async (exe, args) => { calls.push(args); return { code: 0, stdout: 'a'.repeat(64), stderr: '' }; } });
  await backend.start({ id: '12345678-1234-1234-1234-123456789012', memoryMB: 1024, cpus: 1, network: 'isolated' });
  const run = calls[0];
  assert.equal(run[run.indexOf('--cap-drop') + 1], 'ALL');
  const added = run.filter((value, i) => run[i - 1] === '--cap-add');
  for (const forbidden of ['SYS_ADMIN', 'NET_RAW', 'NET_ADMIN', 'MKNOD', 'SYS_PTRACE']) assert.ok(!added.includes(forbidden), forbidden);
});

test('a connected VM without its guest firewall is refused', async () => {
  const manager = new VmManager({ appDir: os.tmpdir(), dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-vm-')) });
  const session = { system: 'linux', dir: os.tmpdir(), key: 'k', port: 1, output: '' };
  manager.log = () => {};
  // No machine listens on this port: the policy cannot be confirmed.
  await assert.rejects(manager.verifyGuestPolicy(session), /pare-feu/);
});
