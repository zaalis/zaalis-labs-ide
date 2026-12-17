'use strict';
// Stand-in for winget: `install` drops a copy of the fake claude at FAKE_WINGET_TARGET.
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
if (process.env.FAKE_ARGS_FILE) fs.writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(args));
console.log('Found Claude Code [Anthropic.ClaudeCode]');
if (process.env.FAKE_WINGET_FAIL) { console.error('Installer failed'); process.exit(1); }
if (args[0] === 'install' && process.env.FAKE_WINGET_TARGET) fs.copyFileSync(path.join(__dirname, 'fake-claude.js'), process.env.FAKE_WINGET_TARGET);
setTimeout(() => process.exit(0), 150);
