'use strict';
const fs = require('node:fs');
const path = require('node:path');
const js = require('@eslint/js');
const espree = require('espree');
const globals = require('globals');

const rules = {
  ...js.configs.recommended.rules,
  // An error that is ignored on purpose says why.
  'no-empty': ['error', { allowEmptyCatch: false }],
  'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true }],
  'no-control-regex': 'off',
  // French comments and texts use non-breaking spaces.
  'no-irregular-whitespace': ['error', { skipComments: true, skipStrings: true, skipTemplates: true }],
};

// The pages load classic scripts that share one global scope. What each file
// declares there is collected, so that a misspelled name is still an error.
function pageGlobals(folder) {
  const found = {};
  for (const name of fs.readdirSync(folder, { recursive: true }).map(String)) {
    if (!name.endsWith('.js') || /(^|[\\/])(vendor|glyphes)[\\/]/.test(name)) continue;
    const source = fs.readFileSync(path.join(folder, name), 'utf8');
    for (const [, id] of source.matchAll(/\b(?:window|globalThis|self|root)\.([A-Za-z_$][\w$]*)\s*=(?!=)/g)) found[id] = 'writable';
    for (const node of espree.parse(source, { ecmaVersion: 2024, sourceType: 'script' }).body) {
      if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') found[node.id.name] = 'writable';
      if (node.type === 'VariableDeclaration') for (const { id } of node.declarations) {
        const names = id.type === 'Identifier' ? [id] : id.type === 'ObjectPattern' ? id.properties.map((p) => p.value || p.argument) : [];
        for (const { name: declared } of names) if (declared) found[declared] = 'writable';
      }
    }
  }
  return found;
}
const vendor = { Terminal: 'readonly', FitAddon: 'readonly' };
const page = (files, folder) => ({
  files,
  languageOptions: { ecmaVersion: 2024, sourceType: 'script', globals: { ...globals.browser, ...globals.serviceworker, ...pageGlobals(folder), ...vendor, module: 'readonly' } },
  rules: {
    ...rules,
    // A top-level name may be used by another file of the page.
    'no-unused-vars': ['error', { vars: 'local', args: 'none', caughtErrors: 'none', ignoreRestSiblings: true }],
    'no-redeclare': ['error', { builtinGlobals: false }],
  },
});

module.exports = [
  { ignores: ['interface/vendor/**'] },
  {
    files: ['src/**/*.js', 'glyphes/server/**/*.js', 'eslint.config.js', 'test/fixtures/*.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'commonjs', globals: globals.node },
    rules,
  },
  page(['interface/*.js', 'interface/script/**/*.js'], path.join(__dirname, 'interface')),
  page(['interface/glyphes/*.js'], path.join(__dirname, 'interface', 'glyphes')),
];
