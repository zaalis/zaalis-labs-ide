'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentdClient, RustAgentBridge, findAgentd } = require('../src/agent/rust-agent-bridge');
const { ConversationEvents } = require('../src/services/conversation-events');
const { EVENTS, METHODS } = require('../interface/script/protocol.generated');

function makeFakeClient() {
  const client = Object.create(AgentdClient.prototype);
  client.nextId = 1;
  client.pending = new Map();
  client.listeners = new Map();
  client.closeListeners = new Set();
  client.buffer = '';
  client.closed = false;
  client.closeError = null;
  client.stderr = '';
  client.stopCalls = 0;
  client.stop = () => {
    client.stopCalls += 1;
    client._close(new Error('stopped'));
    return Promise.resolve();
  };
  client.child = {
    stdin: { write: (_line, cb) => cb && cb() },
    kill: () => {},
  };
  return client;
}

test('AgentdClient._close notifies session listeners and close callbacks', () => {
  const client = makeFakeClient();
  const receivedEvents = [];
  const closeErrors = [];

  client.onSession('ses_1', (frame) => receivedEvents.push(frame));
  client.onClose((err) => closeErrors.push(err));

  const err = new Error('agentd crashed (1)');
  client._close(err);

  assert.equal(client.closed, true);
  assert.equal(receivedEvents.length, 1);
  assert.deepEqual(receivedEvents[0], {
    session_id: 'ses_1',
    type: EVENTS.SESSION_ERROR,
    code: 'daemon_closed',
    message: 'agentd crashed (1)',
  });
  assert.equal(closeErrors.length, 1);
  assert.equal(closeErrors[0].message, 'agentd crashed (1)');
});

test('RustAgentBridge._run rejects promptly when AgentdClient closes mid-turn', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-bridge-close-'));
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-bridge-ws-'));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  const bridge = new RustAgentBridge({ baseDir: path.resolve(__dirname, '..'), dataDir, enabled: true });
  const fakeClient = makeFakeClient();
  fakeClient.request = async (method) => {
    if (method === METHODS.SESSION_CREATE) {
      return {
        session_id: 'ses_crash_1',
        agents: [{
          id: 'agent_lead',
          role: { name: 'assistant' },
          model: { provider: 'mistral' },
          permissions: { mode: 'supervised' },
        }],
      };
    }
    if (method === METHODS.SESSION_PROMPT) {
      return {};
    }
    throw new Error(`Unexpected RPC method: ${method}`);
  };
  bridge._client = () => fakeClient;

  const events = [];
  const runPromise = bridge._run({
    userId: 'user_1',
    keys: {},
    root: workspaceDir,
    model: 'mistral',
    message: 'Bonjour',
  }, (event) => events.push(event));

  // Wait until _run has registered the active session and is awaiting completion.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(bridge.sessions.has('ses_crash_1'), true);

  // Simulate daemon dying before TURN_COMPLETED ever arrives.
  fakeClient._close(new Error('agentd arrete (1): crash'));

  await assert.rejects(
    Promise.race([
      runPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Test timed out: _run hung')), 1000)),
    ]),
    /agentd arrete \(1\): crash/
  );

  assert.equal(bridge.sessions.size, 0);
  assert.ok(events.some((e) => e.type === 'rust_event' && e.event?.type === EVENTS.SESSION_ERROR && e.event?.code === 'daemon_closed'));
});

test('Real AgentdClient stop emits daemon_closed to session listeners', async (t) => {
  const root = path.resolve(__dirname, '..');
  const executable = findAgentd(root);
  if (!executable) return;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-agentd-kill-'));
  const configDir = path.join(dataDir, 'extensions');
  fs.mkdirSync(configDir, { recursive: true });
  const client = new AgentdClient({ executable, dataDir, configDir, keys: {} });
  t.after(async () => {
    await client.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  await client.request(METHODS.HEALTH, {});

  const sessionEvents = [];
  const closeEvents = [];
  client.onSession('ses_real', (frame) => sessionEvents.push(frame));
  client.onClose((err) => closeEvents.push(err));

  await client.stop();
  assert.equal(client.closed, true);
  assert.equal(sessionEvents.length, 1);
  assert.equal(sessionEvents[0].type, EVENTS.SESSION_ERROR);
  assert.equal(sessionEvents[0].code, 'daemon_closed');
  assert.equal(closeEvents.length, 1);
});

test('RustAgentBridge._client ignores ephemeral flags and protects active turns from non-critical diffs', async (t) => {
  const root = path.resolve(__dirname, '..');
  const executable = findAgentd(root);
  if (!executable) return;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-bridge-fp-'));

  const bridge = new RustAgentBridge({ baseDir: root, dataDir, enabled: true });
  let replacedClient;
  // Every daemon has ended before its folder goes away.
  t.after(async () => { await bridge.close(); await replacedClient?.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  const baseRuntime = {
    ollamaUrl: 'http://127.0.0.1:11434',
    ggufUrl: 'http://127.0.0.1:8091',
    compatEndpoints: [],
    workspaceEndpoint: 'http://127.0.0.1:3000/api/internal/rust-workspace',
    workspaceToken: 'ws-tok-1',
    computerEndpoint: 'http://127.0.0.1:3000/api/internal/rust-computer',
    computerToken: 'comp-tok-1',
    browserEndpoint: 'http://127.0.0.1:3000/api/internal/rust-browser',
    browserToken: 'br-tok-1',
    githubToken: 'ghp_123',
    githubReadOnly: false,
    computerControl: false,
  };

  const firstClient = replacedClient = bridge._client('user_1', { openai: 'sk-1' }, [], baseRuntime);

  // Ephemeral per-turn flags must return the exact same client without stopping it.
  const sameAfterFlags = bridge._client('user_1', { openai: 'sk-1' }, [], {
    ...baseRuntime,
    githubReadOnly: true,
    computerControl: true,
  });
  assert.equal(sameAfterFlags, firstClient);

  // Active turn in bridge.sessions must NOT be killed by non-critical config changes.
  bridge.sessions.set('active_ses_1', { client: firstClient, userId: 'user_1' });
  const sameDuringActiveTurn = bridge._client('user_1', { openai: 'sk-1' }, [{ id: 'srv', enabled: true, endpoint: 'http://127.0.0.1:9999' }], {
    ...baseRuntime,
    workspaceEndpoint: '',
    workspaceToken: '',
    githubToken: undefined,
  });
  assert.equal(sameDuringActiveTurn, firstClient);
  assert.equal(firstClient.closed, false);

  // Once the active turn ends, a real static config change restarts the client.
  bridge.sessions.clear();
  const replaced = bridge._client('user_1', { openai: 'sk-1' }, [], {
    ...baseRuntime,
    computerToken: 'comp-tok-2',
  });
  assert.notEqual(replaced, firstClient);
});

test('ConversationEvents preserves sequence numbers and writes asynchronously without blocking', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-conv-events-'));
  const subDir = path.join(dir, 'nested', 'events');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const events = new ConversationEvents(subDir);
  const total = 40;
  const seqs = [];

  for (let i = 1; i <= total; i++) {
    const seq = events.append('user-1', 'chat', 'conv-1', 'turn-1', { type: 'text_delta', text: `tok-${i}` });
    seqs.push(seq);
  }

  assert.deepEqual(seqs, Array.from({ length: total }, (_, idx) => idx + 1));

  // Before flush finishes, list() must still return all buffered events in strict order without duplicates.
  const immediate = events.list('user-1', 'chat', 'conv-1', 0, 1000);
  assert.equal(immediate.lastSeq, total);
  assert.equal(immediate.events.length, total);
  assert.deepEqual(immediate.events.map((f) => f.seq), seqs);

  // After flush(), everything is persisted cleanly on disk in strict order.
  await events.flush();

  const file = events.file('user-1', 'chat', 'conv-1');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, total);

  // A fresh instance reads the persisted JSONL and continues at total + 1.
  const reloaded = new ConversationEvents(subDir);
  const listed = reloaded.list('user-1', 'chat', 'conv-1', 0, 1000);
  assert.equal(listed.lastSeq, total);
  assert.equal(listed.events.length, total);
  assert.equal(listed.events[0].event.text, 'tok-1');
  assert.equal(listed.events[total - 1].event.text, `tok-${total}`);

  const nextSeq = reloaded.append('user-1', 'chat', 'conv-1', 'turn-2', { type: 'done' });
  assert.equal(nextSeq, total + 1);
  await reloaded.flush();

  const finalListed = reloaded.list('user-1', 'chat', 'conv-1', total, 1000);
  assert.equal(finalListed.events.length, 1);
  assert.equal(finalListed.events[0].seq, total + 1);
  assert.equal(finalListed.lastSeq, total + 1);
});
