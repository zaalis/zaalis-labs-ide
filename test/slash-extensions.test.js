'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { CommandsStore, splitArgs } = require('../src/agent/commands-store');
const { FileCheckpoints } = require('../src/agent/file-checkpoints');
const { headerParam, safeUrl } = require('../src/agent/mcp-oauth');
const { fromRegistry } = require('../src/agent/mcp-directory');
const { BRANCH } = require('../src/app/git-routes');
const { interval, words, SPECS } = require('../src/cli/extra-commands');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-slash-'));

test('custom commands are listed from the project and expanded with arguments', () => {
  const user = tmp(); const project = tmp();
  fs.mkdirSync(path.join(project, '.claude', 'commands', 'git'), { recursive: true });
  fs.writeFileSync(path.join(project, '.claude', 'commands', 'hello.md'), '---\ndescription: Dit bonjour\nargument-hint: <nom>\n---\nSalue $1 puis parle de $ARGUMENTS.\n');
  fs.writeFileSync(path.join(project, '.claude', 'commands', 'git', 'fix.md'), 'Corrige le dernier commit.');
  const store = new CommandsStore();
  const list = store.list(user, project);
  assert.deepEqual(list.map((c) => c.name).sort(), ['git:fix', 'hello']);
  const hello = store.get(user, project, 'hello');
  assert.equal(hello.argumentHint, '<nom>');
  assert.equal(store.expand(hello, 'Alice la mer'), 'COMMANDE /hello\n\nSalue Alice puis parle de Alice la mer.');
  assert.match(store.expand(store.get(user, project, 'git:fix'), 'vite'), /Corrige le dernier commit\.[\s\S]*vite/);
  assert.deepEqual(splitArgs('a "b c" d'), ['a', 'b c', 'd']);
});

test('checkpoints restore the files and can undo the restore', { skip: spawnSync('git', ['--version']).status !== 0 }, async () => {
  const data = tmp(); const root = tmp();
  fs.writeFileSync(path.join(root, 'a.txt'), 'v1');
  const checkpoints = new FileCheckpoints(data);
  const first = await checkpoints.create('u1', root, 'tour 1');
  assert.equal((await checkpoints.create('u1', root, 'tour 1')).id, first.id, 'same request, same files: reused');
  fs.writeFileSync(path.join(root, 'a.txt'), 'v2');
  fs.writeFileSync(path.join(root, 'new.txt'), 'x');
  const changes = await checkpoints.preview('u1', root, first.id);
  assert.deepEqual(changes.map((c) => c.status + c.path).sort(), ['Anew.txt', 'Ma.txt']);
  const result = await checkpoints.restore('u1', root, first.id);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'v1');
  assert.equal(fs.existsSync(path.join(root, 'new.txt')), false);
  assert.equal(result.removed, 1);
  await checkpoints.restore('u1', root, result.safety);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'v2');
  assert.equal(fs.existsSync(path.join(root, 'new.txt')), true);
});

test('MCP OAuth only trusts HTTPS or loopback addresses', () => {
  assert.ok(safeUrl('https://mcp.notion.com/mcp'));
  assert.ok(safeUrl('http://127.0.0.1:4555/mcp'));
  assert.equal(safeUrl('http://evil.example/token'), null);
  assert.equal(safeUrl('https://user:pw@host/x'), null);
  assert.equal(headerParam('Bearer error="invalid_token", resource_metadata="https://a/b"', 'resource_metadata'), 'https://a/b');
});

test('MCP registry entries map to runnable servers', () => {
  const remote = fromRegistry({ server: { name: 'io.example/remote', description: 'd', remotes: [{ type: 'streamable-http', url: 'https://x.example/mcp' }] } });
  assert.equal(remote.transport, 'http');
  assert.equal(remote.endpoint, 'https://x.example/mcp');
  const npm = fromRegistry({ server: { name: 'io.example/npm', packages: [{ registryType: 'npm', identifier: '@example/mcp' }] } });
  assert.equal(npm.command, 'npx');
  assert.ok(npm.args.includes('@example/mcp'));
});

test('git branch names are validated and CLI helpers parse their input', () => {
  assert.ok(BRANCH.test('feature/test-slash'));
  assert.ok(!BRANCH.test('bad name; rm -rf'));
  assert.ok(!BRANCH.test('-option'));
  assert.equal(interval('10m'), 10);
  assert.equal(interval('2h'), 120);
  assert.equal(interval('1d'), 1440);
  assert.equal(interval('abc'), null);
  assert.deepEqual(words('read mock "mem://a b"'), ['read', 'mock', 'mem://a b']);
  for (const name of ['mcp', 'skills', 'rewind', 'btw', 'commit', 'pr', 'branch', 'pr-comments', 'prs', 'issue', 'add-dir', 'hooks', 'loop', 'commands', 'keybindings']) {
    assert.ok(SPECS.some((spec) => spec.name === name), name);
  }
});

// The two functions run as shipped, in a page reduced to what they touch.
function composer(projectRoot) {
  const vm = require('node:vm');
  const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'interface', 'script', name), 'utf8').replace(/\r\n/g, '\n');
  const cut = (source, start, end) => { const at = source.indexOf(start); assert.ok(at >= 0, start); return source.slice(at, source.indexOf(end, at)); };
  const input = { value: '', dispatchEvent() {} };
  const context = vm.createContext({
    input, slashInput: input, state: { projectRoot, language: 'fr' }, chatAbort: null, sent: [], notices: [], SLASH_HANDLERS: {}, Event: class {},
    SLASH_COMMANDS: [{ name: 'run' }, { name: 'remember' }, { name: 'grep' }],
    document: { getElementById: () => input }, $: () => null, _lang: () => 'fr', closeSlash() {}, resetInput: (el) => { el.value = ''; }, createChatDraft: (text) => text,
  });
  vm.runInContext('const sendChat = (text) => sent.push(text); const _sysMsg = (out, text) => notices.push(text);\n'
    + cut(read('commands.js'), 'let _running', '// Split an argument')
    + cut(read('commands.js'), 'async function runSlashCommand', '\n}\n') + '\n}\n'
    + "for (const { name } of SLASH_COMMANDS) SLASH_HANDLERS[name] = (arg, out, lang) => { if (_needProject(out, lang)) notices.push('ran ' + name + ' ' + arg); };\n"
    + cut(read('ai-chat.js'), 'function handleChatSubmit', '\n}\n') + '\n}\n', context);
  return { context, submit: (text) => { input.value = text; context.handleChatSubmit(); return input.value; } };
}

test('a message starting with # or ! is sent as is without a project, or on several lines', () => {
  for (const text of ['# Mon titre', '! attention', '# Titre\nle reste']) {
    const { context, submit } = composer(null);
    assert.equal(submit(text), '');
    assert.deepEqual([...context.sent], [text]);
    assert.equal(context.notices.length, 0);
  }
  const open = composer('C:\\projet');
  open.submit('# Titre\nle reste');
  assert.deepEqual([...open.context.sent], ['# Titre\nle reste']);
  open.submit('!npm test'); open.submit('# une note');
  assert.deepEqual([...open.context.notices], ['ran run npm test', 'ran remember une note']);
});

test('a command refused for lack of a project says its name and gives the text back', () => {
  const { context, submit } = composer(null);
  assert.equal(submit('/grep mon long texte'), '/grep mon long texte');
  assert.match(context.notices[0], /\/grep a besoin d'un dossier de projet/);
});
