'use strict';
// The IDE opens with its own fonts and asks nothing of another site.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ui = path.join(__dirname, '..', 'interface');
test('the interface loads nothing from the Internet at start', () => {
  const page = fs.readFileSync(path.join(ui, 'index.html'), 'utf8');
  const loaded = [...page.matchAll(/<(?:script|link)[^>]*(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(loaded.length > 20);
  assert.deepEqual(loaded.filter((url) => /^(https?:)?\/\//.test(url)), []);
  for (const url of loaded) {
    const file = path.join(ui, url.split('?')[0]);
    assert.ok(fs.existsSync(file), url);
    if (file.endsWith('.css')) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /url\(["']?https?:|@import/, url);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(ui, 'script', 'splash.js'), 'utf8'), /fonts\.googleapis/);
});
test('the local fonts exist, with their licence', () => {
  const css = fs.readFileSync(path.join(ui, 'base.css'), 'utf8');
  const fonts = [...css.matchAll(/url\('(fonts\/[^']+)'\)/g)].map((m) => m[1]);
  assert.equal(fonts.length, 2);
  for (const font of fonts) assert.equal(fs.readFileSync(path.join(ui, font)).subarray(0, 4).toString('latin1'), 'wOF2');
  assert.match(fs.readFileSync(path.join(ui, 'fonts', 'LICENSE.txt'), 'utf8'), /SIL Open Font License/i);
});
