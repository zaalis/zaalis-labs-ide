'use strict';
const js = require('@eslint/js');
const globals = require('globals');

// Linted so far: the server and the modules written since its split. Add a
// folder here once it is clean.
module.exports = [
  {
    files: ['src/**/*.js', 'eslint.config.js', 'test/fixtures/*.js'],
    ...js.configs.recommended,
    languageOptions: { ecmaVersion: 2024, sourceType: 'commonjs', globals: globals.node },
    rules: {
      ...js.configs.recommended.rules,
      // An error that is ignored on purpose says why.
      'no-empty': ['error', { allowEmptyCatch: false }],
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true }],
      'no-control-regex': 'off',
    },
  },
];
