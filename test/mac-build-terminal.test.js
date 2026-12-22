'use strict';
// /build-mac and /mac in the terminal, and what the approval shows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fakeMac, posix } = require('./helpers/fake-mac');
const { Workshop } = require('../src/mac-build/manager');
const { createMacCommands } = require('../src/cli/mac-build-command');
const skip = posix ? false : 'the pretend Mac needs a POSIX system';

// The routes only pass these calls on (see mac-build-routes.js).
async function terminal(command, answers = []) {
  const mac = fakeMac(), root = path.join(mac.root, 'app'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'zaalis.build.json'), JSON.stringify({ command }));
  const shop = new Workshop({ directory: path.join(mac.data, 'mac-build'), owner: 'moi', options: { link: mac.link, build: { pauses: [50, 50, 100] }, browse: async () => ({ machines: [], addresses: [] }), presence: { knock: async () => 'open', lookup: async () => [], browse: async () => ({ addresses: [] }) } } });
  shop.configure({ trigger: 'manual' });
  const lines = [], asked = [];
  const plain = (text) => text;
  const commands = createMacCommands({
    projectRoot: () => root, out: (text) => lines.push(text), color: { bold: plain, dim: plain, green: plain, brand: plain, yellow: plain }, pause: () => new Promise((resolve) => setTimeout(resolve, 40)),
    question: async (label) => { asked.push(label); return answers.shift() || ''; },
    get: async (url) => { const log = /builds\/(\w+)\/log/.exec(url); return JSON.parse(JSON.stringify(log ? { text: shop.log(log[1]) } : await shop.view(root))); },
    post: async (url, body) => {
      const answer = /questions\/(\w+)/.exec(url), stop = /builds\/(\w+)\/stop/.exec(url);
      if (answer) return shop.answer(answer[1], body.answer, body.digest);
      if (stop) return shop.stop(stop[1]);
      return shop.describeRun(await shop.request(body.root, { choice: body.choice }));
    },
  });
  return { mac, shop, commands, asked, text: () => lines.join('\n'), dispose: () => { shop.close(); mac.dispose(); } };
}
const associate = (env) => env.shop.associate({ address: '192.168.1.40', user: 'marie', hostKey: env.mac.config.hostKey });

test('the terminal shows the exact command, asks once, follows the log and gives the files', { skip }, async () => {
  const env = await terminal('echo "ligne une"; sleep 0.3; echo "ligne deux"; echo x > "$ZAALIS_OUT/App.dmg"', ['t']);
  try {
    await assert.rejects(env.commands.run('build-mac', ''), /Aucun Mac associé/);
    await associate(env);
    await env.commands.run('build-mac', '', { follow: true });
    assert.match(env.text(), /echo "ligne une"; sleep 0\.3/);
    assert.equal(env.text().match(/^ligne une$/gm).length, 1, 'each line is printed once');
    assert.match(env.text(), /^ligne deux$/m); assert.match(env.text(), /✓ App\.dmg/);
    await env.commands.run('build-mac', '', { follow: true });
    assert.equal(env.asked.length, 1, '« toujours » is remembered');
    await env.commands.run('mac', ''); assert.match(env.text(), /MacBook de test · Silicon[\s\S]*connecté[\s\S]*Dernière compilation : app — réussi/);
    await assert.rejects(env.commands.run('build-mac', 'inconnue'), /Cible inconnue/);
  } finally { env.dispose(); }
});

test('without an answer nothing runs; a failure and a stop are told', { skip }, async () => {
  const env = await terminal('echo parti >> "$HOME/trace"; echo "a.c:1: error: raté"; exit 3', ['', 'u']);
  try {
    await associate(env);
    await env.commands.run('build-mac', '', { follow: true });
    assert.match(env.text(), /Compilation : refusé/); assert.equal(fs.existsSync(path.join(env.mac.home, 'trace')), false);
    await assert.rejects(env.commands.run('build-mac', '', { follow: true }), /a\.c:1: error: raté/);
    await env.commands.run('build-mac', 'stop'); assert.match(env.text(), /Aucune compilation en cours/);
  } finally { env.dispose(); }
});

test('characters that hide a part of the command are written out in the approval', { skip }, async () => {
  const env = await terminal('echo ok \u202e\u001b[8m; rm -rf ~/Documents');
  try {
    await associate(env);
    await env.commands.run('build-mac', '', { follow: true });
    assert.match(env.text(), /echo ok ⟨U\+202E⟩⟨U\+001B⟩\[8m; rm -rf ~\/Documents/);
  } finally { env.dispose(); }
});
