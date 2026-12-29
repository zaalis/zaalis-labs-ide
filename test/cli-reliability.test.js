'use strict';
// What happened when the subscription programs were slow, half-updated or gone,
// and when the agent core stopped in the middle of a request.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
function fresh(file) { const id = require.resolve(file); delete require.cache[id]; return require(file); }
function sandbox(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-cli-'));
  const saved = {};
  for (const [key, value] of Object.entries(env)) { saved[key] = process.env[key]; process.env[key] = value; }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return dir;
}
// A stand-in whose behaviour is changed while the test runs.
function program(dir) {
  const file = path.join(dir, 'claude.js'), mode = path.join(dir, 'mode');
  fs.writeFileSync(file, `const fs=require('fs');let mode='';try{mode=fs.readFileSync(${JSON.stringify(mode)},'utf8')}catch{}
    if(mode==='broken')process.exit(1);else require(${JSON.stringify(FAKE)});`);
  return { file, set: value => fs.writeFileSync(mode, value) };
}

test('a subscription known from the last launch is offered at once, then confirmed', async (t) => {
  const dir = sandbox(t);
  const bin = program(dir);
  sandbox(t, { ZAALIS_CLAUDE_BIN: bin.file, ZAALIS_CLAUDE_LATEST: '' });
  const file = path.join(dir, 'state.json');
  const first = fresh('../src/accounts/claude-code');
  first.configure({ file });
  assert.equal(first.cachedStatus(), null);
  assert.equal(first.checking(), true);
  assert.equal((await first.status()).ready, true);
  assert.equal(first.checking(), false);
  const saved = fs.readFileSync(file, 'utf8');
  assert.equal(JSON.parse(saved).status.ready, true);

  const second = fresh('../src/accounts/claude-code');
  second.configure({ file });
  const known = second.cachedStatus();
  assert.equal(known.ready, true);
  assert.equal(known.assumed, true);
  assert.equal(second.checking(), true);
  await second.status();
  assert.equal(second.cachedStatus().assumed, undefined);
});

test('a program that does not answer for a moment does not disconnect the subscription, a sign-out does', async (t) => {
  const dir = sandbox(t);
  const bin = program(dir);
  sandbox(t, { ZAALIS_CLAUDE_BIN: bin.file, ZAALIS_CLAUDE_LATEST: '', FAKE_AUTH: 'ready' });
  const claude = fresh('../src/accounts/claude-code');
  assert.equal((await claude.status()).ready, true);
  bin.set('broken');
  const during = await claude.status({ force: true });
  assert.equal(during.ready, true);
  assert.equal(during.assumed, true);
  bin.set('');
  process.env.FAKE_AUTH = 'out';
  const after = await claude.status({ force: true });
  assert.equal(after.ready, false);
  assert.equal(after.reason, 'not_logged_in');
});

test('a forced check never returns a reading begun before it, and a declined update is not announced again', async (t) => {
  const dir = sandbox(t), versionFile = path.join(dir, 'version');
  fs.writeFileSync(versionFile, '1.0.0');
  sandbox(t, { ZAALIS_CLAUDE_BIN: FAKE, ZAALIS_CLAUDE_LATEST: '100.0.0', FAKE_VERSION_FILE: versionFile });
  const claude = fresh('../src/accounts/claude-code');
  const early = claude.status();
  await new Promise(resolve => { setTimeout(resolve, 400); });
  fs.writeFileSync(versionFile, '2.0.0');
  assert.equal((await claude.status({ force: true })).version, '2.0.0');
  await early;
  // `claude update` follows its own channel (99.0.0 here) whatever the registry says.
  const finish = async () => {
    const job = claude.startInstall('update');
    for (;;) {
      const state = claude.installState(job.id);
      if (state.state !== 'running') return state;
      await new Promise(resolve => { setTimeout(resolve, 30); });
    }
  };
  const updated = await finish();
  assert.deepEqual([updated.state, updated.version, updated.changed], ['done', '99.0.0', true]);
  assert.equal(claude.cachedStatus().updateAvailable, true);
  const same = await finish();
  assert.deepEqual([same.state, same.changed], ['done', false]);
  assert.equal(claude.cachedStatus().updateAvailable, false);
});

test('a request waits for a program that is replacing itself', async (t) => {
  const dir = sandbox(t), file = path.join(dir, 'claude.js');
  const source = `require(${JSON.stringify(FAKE)});`;
  fs.writeFileSync(file, source);
  sandbox(t, { ZAALIS_CLAUDE_BIN: file, ZAALIS_CLAUDE_LATEST: '' });
  const claude = fresh('../src/accounts/claude-code');
  await claude.status();
  fs.renameSync(file, `${file}.old`);
  setTimeout(() => fs.writeFileSync(file, source), 600);
  const answer = await claude.collect({ model: 'sonnet', messages: [{ role: 'user', content: 'WHOLE-ONLY' }] });
  assert.equal(answer.choices[0].message.content, 'Réponse entière');
});

test('the last model list is kept when the program cannot give it', async (t) => {
  const dir = sandbox(t), file = path.join(dir, 'claude.js'), mode = path.join(dir, 'mode'), state = path.join(dir, 'state.json');
  fs.writeFileSync(mode, 'list');
  fs.writeFileSync(file, `if(process.argv.includes('--input-format')){const list=require('fs').readFileSync(${JSON.stringify(mode)},'utf8')==='list';
    if(list)console.log(JSON.stringify({response:{request_id:'catalog',response:{models:[{value:'sonnet',displayName:'Sonnet'}]}}}));process.exit(list?0:1);}
    require(${JSON.stringify(FAKE)});`);
  sandbox(t, { ZAALIS_CLAUDE_BIN: file, ZAALIS_CLAUDE_LATEST: '' });
  const first = fresh('../src/accounts/claude-code');
  first.configure({ file: state });
  assert.deepEqual((await first.modelCatalog()).map(row => row.slug), ['sonnet']);
  fs.writeFileSync(mode, 'nothing');
  const second = fresh('../src/accounts/claude-code');
  second.configure({ file: state });
  assert.deepEqual((await second.modelCatalog()).map(row => row.displayName), ['Sonnet']);
});

// --- Agent core ---------------------------------------------------------------
const { RustAgentBridge, AgentdClient } = require('../src/agent/rust-agent-bridge');

test('a core that stops while it is written to rejects the request instead of stopping the server', async () => {
  // Reads nothing and quits: the next writes meet a closed pipe.
  const client = Object.create(AgentdClient.prototype);
  const { spawn } = require('node:child_process');
  const real = require('node:child_process').spawn;
  require('node:child_process').spawn = () => spawn(process.execPath, ['-e', 'setTimeout(()=>process.exit(0),50)'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let made;
  try { made = new (fresh('../src/agent/rust-agent-bridge').AgentdClient)({ executable: 'x', dataDir: os.tmpdir(), keys: {} }); }
  finally { require('node:child_process').spawn = real; }
  assert.ok(client);
  const big = 'x'.repeat(400000), results = [];
  for (let i = 0; i < 40; i += 1) { results.push(made.request('tools.list', { big }).then(() => 'ok', () => 'rejected')); await new Promise(resolve => { setTimeout(resolve, 5); }); }
  assert.deepEqual([...new Set(await Promise.all(results))], ['rejected']);
  assert.equal(made.closed, true);
});

function bridgeWith(clients) {
  const bridge = Object.create(RustAgentBridge.prototype);
  Object.assign(bridge, { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-bridge-')), clients: new Map(), sessions: new Map(), knownSessions: new Map(), skillRevisions: new Map(), sessionMemories: new Map() });
  bridge._client = () => clients.shift();
  return bridge;
}
class Core extends EventEmitter {
  constructor(script) { super(); this.closed = false; this.turns = 0; this.script = script; this.calls = []; }
  hold() { this.turns += 1; }
  release() { this.turns -= 1; }
  onSession(id, listener) { this.listener = listener; return () => {}; }
  onClose() { return () => {}; }
  request(method, params) { this.calls.push(method); return this.script(this, method, params); }
}
const session = { session_id: 's', agents: [{ id: 'lead', role: { name: 'lead' } }] };

test('a core lost before the turn began is replaced and the request goes on', async () => {
  const dead = new Core(core => { core.closed = true; return Promise.reject(new Error('agentd arrete (1)')); });
  const alive = new Core((core, method) => {
    if (method === 'session.create') return Promise.resolve(session);
    setImmediate(() => { core.listener({ type: 'text_delta', agent_id: 'lead', text: 'Bonjour' }); core.listener({ type: 'turn_completed' }); });
    return Promise.resolve({});
  });
  const result = await bridgeWith([dead, alive]).run({ userId: 'u', root: os.tmpdir(), model: 'x', message: 'salut' }, () => {});
  assert.equal(result.response, 'Bonjour');
  assert.equal(alive.turns, 0);
});

test('a core replaced by new settings finishes its answers before it stops', () => {
  const client = Object.create(AgentdClient.prototype);
  Object.assign(client, { turns: 0, retired: false, stopped: 0, stop() { this.stopped += 1; } });
  client.hold(); client.hold(); client.retire();
  assert.equal(client.stopped, 0);
  client.release(); assert.equal(client.stopped, 0);
  client.release(); assert.equal(client.stopped, 1);
});
