'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { knownHostsFile } = require('../src/runtime/ssh-options');

const ssh = spawnSync('ssh', ['-V']).status === 0;
test('ssh reads one known_hosts file, whatever the name of the account', { skip: !ssh && 'ssh is not installed' }, () => {
  const read = (option) => /^userknownhostsfile (.*)$/m.exec(spawnSync('ssh', ['-G', '-F', 'none', '-o', option, 'host'], { encoding: 'utf8' }).stdout)?.[1];
  assert.match(read(knownHostsFile('/home/Jean Dupont/100% à moi/known_hosts', false)), /^"?\/home\/Jean Dupont\/100%+ à moi\/known_hosts"?$/);
  assert.equal(read(knownHostsFile('C:\\Users\\Jean\\known_hosts', true)), 'C:/Users/Jean/known_hosts');
});
