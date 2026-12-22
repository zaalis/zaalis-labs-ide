'use strict';

// Refuses a tracked file over 5 MB: installers and videos belong in the
// GitHub releases, and Git keeps every version of them for ever.
//   node scripts/check-large-files.js

const { execFileSync } = require('node:child_process');

const LIMIT = 5 * 1024 * 1024;
// Already in the repository. Add nothing here: publish the file instead.
const KNOWN = new Set([
  'glyphes/media/demo-phone.mp4',
  'native/packages/webview2/build/native/arm64/WebView2LoaderStatic.lib',
  'native/packages/webview2/build/native/x64/WebView2LoaderStatic.lib',
  'native/packages/webview2/build/native/x86/WebView2LoaderStatic.lib',
]);

// What the index holds, so a file staged but not committed is caught too.
function largeFiles(cwd, limit = LIMIT, known = KNOWN) {
  const git = (args, input) => execFileSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  const entries = git(['ls-files', '-s', '-z']).split('\0').filter(Boolean).map((line) => {
    const [, mode, id, file] = /^(\d+) ([0-9a-f]+) \d\t([\s\S]+)$/.exec(line);
    return { mode, id, file };
  }).filter((entry) => entry.mode !== '160000'); // submodules have no content here
  const sizes = git(['cat-file', '--batch-check=%(objectsize)'], entries.map((entry) => entry.id).join('\n')).trim().split('\n');
  return entries.map(({ file }, index) => ({ file, size: Number(sizes[index]) }))
    .filter(({ file, size }) => size > limit && !known.has(file)).sort((a, b) => b.size - a.size);
}

if (require.main === module) {
  const found = largeFiles(process.cwd());
  for (const { file, size } of found) console.error(`${(size / 1048576).toFixed(1)} Mo  ${file}`);
  if (found.length) { console.error('Fichiers de plus de 5 Mo : publiez-les dans une release GitHub plutôt que dans le dépôt.'); process.exit(1); }
  console.log('No tracked file over 5 MB (known exceptions aside).');
}

module.exports = { largeFiles };
