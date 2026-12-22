'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const { largeFiles } = require('../scripts/check-large-files');

test('a large file is caught as soon as it is staged, whatever its name', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-large-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: directory, stdio: 'pipe' });
  git('init', '-q');
  for (const name of ['petit.txt', 'vidéo été.mp4', 'connu.lib', 'non suivi.bin']) fs.writeFileSync(path.join(directory, name), name === 'petit.txt' ? 'x' : 'x'.repeat(2000));
  git('add', 'petit.txt', 'vidéo été.mp4', 'connu.lib');
  assert.deepEqual(largeFiles(directory, 1000, new Set(['connu.lib'])), [{ file: 'vidéo été.mp4', size: 2000 }]);
});
