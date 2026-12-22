'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { AgentdClient, RustAgentBridge, findAgentd } = require('../src/agent/rust-agent-bridge');
const { EVENTS, METHODS } = require('../interface/script/protocol.generated');

function makeFakeClient() {
  const client = Object.create(AgentdClient.prototype);
  client.nextId = 1;
  client.pending = new Map();
  client.listeners = new Map();
  client.eventListeners = new Set();
  client.closeListeners = new Set();
  client.buffer = '';
  client.closed = false;
  client.closeError = null;
  client.stderr = '';
  client.stop = () => {
    client._close(new Error('stopped'));
    return Promise.resolve();
  };
  client.child = {
    stdin: { write: (_line, cb) => cb && cb() },
    kill: () => {},
  };
  return client;
}

test('RustAgentBridge swarm methods work end-to-end against real zaalis-agentd', async (t) => {
  const baseDir = path.resolve(__dirname, '..');
  const executable = findAgentd(baseDir);
  assert.ok(executable, 'zaalis-agentd binary must be present');

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-swarm-data-'));
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-swarm-ws-'));
  const provider = http.createServer(async (req, res) => {
    for await (const _chunk of req) {}
    if (req.method === 'GET') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ data: [{ id: 'fixture-1' }, { id: 'fixture-2' }] }));
    }
    res.setHeader('content-type', 'text/event-stream');
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Worker ok.' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const compatBase = `http://127.0.0.1:${provider.address().port}/v1`;
  const bridge = new RustAgentBridge({ baseDir, dataDir, enabled: true });

  t.after(async () => {
    await bridge.close();
    await new Promise((resolve) => provider.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  const created = await bridge.createSwarm('user_1', {
    root: workspaceDir,
    keys: {},
    runtimeConfig: { compatEndpoints: [{ id: 'custom', base_url: compatBase, key: 'sk-test-swarm' }] },
    model: { provider: 'compat', model: 'custom::fixture-1' },
    permissionMode: 'read-only',
    language: 'en',
    title: 'Swarm API Test',
    goal: 'Verify swarm RPC lifecycle',
  });
  assert.ok(created.sessionId);
  assert.ok(Array.isArray(created.agents) && created.agents.length >= 1);

  const sid = created.sessionId;
  const frames = [];
  const closeEvents = [];
  const unsubscribe = bridge.subscribeSwarm(
    'user_1',
    sid,
    (frame) => frames.push(frame),
    (err) => closeEvents.push(err)
  );

  const initial = await bridge.swarmState('user_1', sid);
  assert.equal(initial.session_id, sid);
  assert.equal(initial.title, 'Swarm API Test');
  assert.equal(initial.goal?.objective, 'Verify swarm RPC lifecycle');

  const thread = await bridge.swarmCreateThread('user_1', sid, {
    title: 'Backend',
    description: 'Bridge routes',
  });
  assert.ok(thread.id);
  assert.equal(thread.title, 'Backend');

  const updatedThread = await bridge.swarmUpdateThread('user_1', sid, {
    threadId: thread.id,
    status: 'moving',
  });
  assert.equal(updatedThread.status, 'moving');

  const task = await bridge.swarmCreateTask('user_1', sid, {
    threadId: thread.id,
    title: 'Wire bridge',
    description: 'Implement swarm wrappers',
    acceptanceCriteria: 'All tests pass',
    filesOwned: ['src/agent/rust-agent-bridge.js'],
  });
  assert.ok(task.id);
  assert.equal(task.thread_id, thread.id);
  assert.equal(task.version, 1);

  const updatedTask = await bridge.swarmUpdateTask('user_1', sid, {
    taskId: task.id,
    status: 'in_progress',
    expectedVersion: task.version,
    artifactRefs: ['src/agent/rust-agent-bridge.js'],
  });
  assert.equal(updatedTask.status, 'in_progress');
  assert.equal(updatedTask.version, 2);
  assert.deepEqual(updatedTask.artifact_refs, ['src/agent/rust-agent-bridge.js']);

  const post = await bridge.swarmPost('user_1', sid, {
    kind: 'progress',
    body: 'Task moved to in_progress',
    threadId: thread.id,
    taskId: task.id,
  });
  assert.ok(post.id);
  assert.equal(post.kind, 'progress');
  assert.equal(post.thread_id, thread.id);
  assert.equal(post.task_id, task.id);

  const added = await bridge.swarmAddMember('user_1', sid, {
    name: 'worker-1',
    brief: 'Assist with verification',
    role: { name: 'worker', label: 'Worker', mutating: false },
    swarmRole: 'worker',
    model: { provider: 'compat', model: 'custom::fixture-1' },
    workspaceMode: 'inherit',
  });
  assert.ok(added.agent?.id);
  assert.equal(added.agent.roster_name, 'worker-1');
  assert.equal(added.agent.swarm_role, 'worker');

  // worker-1 answers its brief first, and a member at work keeps its model. It
  // also looks asleep just before that turn, so the switch itself is retried.
  const switchModel = () => bridge.swarmSwitchModel('user_1', sid, {
    name: 'worker-1',
    model: { provider: 'compat', model: 'custom::fixture-2' },
    reason: 'quota fallback',
  });
  const waitStart = Date.now();
  let switched;
  while (!switched) {
    try { switched = await switchModel(); }
    catch (error) {
      if (!/tour actif/.test(error.message) || Date.now() - waitStart > 5000) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  assert.equal(switched.agent?.model?.provider, 'compat');
  assert.equal(switched.agent?.model?.model, 'custom::fixture-2');

  const killed = await bridge.swarmKillMember('user_1', sid, {
    name: 'worker-1',
    discardUnmerged: true,
  });
  assert.equal(killed.killed, true);
  assert.equal(killed.agent_id, added.agent.id);

  const mergeStatus = await bridge.swarmMergeStatus('user_1', sid);
  assert.ok(Array.isArray(mergeStatus.entries));

  const finalState = await bridge.swarmState('user_1', sid);
  assert.equal(finalState.threads.length, 1);
  assert.equal(finalState.tasks.length, 1);
  assert.ok(finalState.posts.some((entry) => entry.id === post.id));

  // Allow stdout event frames from agentd to flush through.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(frames.some((f) => f.type === EVENTS.BOARD_POSTED));
  assert.ok(frames.some((f) => f.type === EVENTS.TASK_UPDATED));
  assert.ok(frames.some((f) => f.type === EVENTS.THREAD_UPDATED));
  assert.ok(frames.some((f) => f.type === EVENTS.AGENT_MODEL_SWITCHED));

  // Unsubscribe must be idempotent and stop further deliveries.
  unsubscribe();
  unsubscribe();
  const countAfterUnsub = frames.length;
  await bridge.swarmPost('user_1', sid, { kind: 'progress', body: 'After unsubscribe' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(frames.length, countAfterUnsub);

  // Ownership check: another user gets 404.
  await assert.rejects(
    () => bridge.swarmState('user_2', sid),
    (err) => err && err.status === 404
  );
  assert.throws(
    () => bridge.subscribeSwarm('user_2', sid, () => {}),
    (err) => err && err.status === 404
  );

  // Resume fallback when knownSessions does not hold the entry yet.
  bridge.knownSessions.delete(String(sid));
  const resumedState = await bridge.swarmState('user_1', sid, 0, { keys: {} });
  assert.equal(resumedState.session_id, sid);
  assert.equal(bridge.knownSessions.has(String(sid)), true);
  assert.equal(closeEvents.length, 0);
});

test('RustAgentBridge validates swarm root, normalizes payloads, and filters subscribeSwarm frames', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-swarm-unit-'));
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-swarm-unit-ws-'));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  const bridge = new RustAgentBridge({ baseDir: path.resolve(__dirname, '..'), dataDir, enabled: true });
  await assert.rejects(
    () => bridge.createSwarm('user_1', { root: path.join(workspaceDir, 'missing'), model: { provider: 'mistral' } }),
    (err) => err && err.status === 400
  );

  const calls = [];
  const fakeClient = makeFakeClient();
  fakeClient.request = async (method, params) => {
    calls.push({ method, params });
    if (method === METHODS.SESSION_CREATE) {
      return { session_id: 'ses_swarm_mock', agents: [{ id: 'ag_coord' }], seq: 0 };
    }
    if (method === METHODS.SWARM_MERGE_LAND) {
      return { agent_id: params.agent_id, branch: 'swarm/worker-1', status: 'merged', files: 1 };
    }
    if (method === METHODS.SESSION_PROMPT) {
      return { accepted: true };
    }
    return {};
  };
  bridge._client = () => fakeClient;

  const created = await bridge.createSwarm('user_1', {
    root: workspaceDir,
    model: 'mistral',
    submodel: 'mistral-medium-3-5',
    title: 'Mock Swarm',
    goal: 'Test normalization',
  });
  assert.equal(created.sessionId, 'ses_swarm_mock');
  assert.equal(calls[0].method, METHODS.SESSION_CREATE);
  assert.equal(calls[0].params.mode, 'swarm');
  assert.deepEqual(calls[0].params.model, { provider: 'mistral', model: 'mistral-medium-3-5' });

  await bridge.swarmLand('user_1', 'ses_swarm_mock', {
    agentId: 'ag_1',
    taskId: 'tsk_1',
    verifyCommand: 'npm test',
  });
  assert.deepEqual(calls[1], {
    method: METHODS.SWARM_MERGE_LAND,
    params: {
      session_id: 'ses_swarm_mock',
      agent_id: 'ag_1',
      task_id: 'tsk_1',
      verify_command: 'npm test',
    },
  });

  await bridge.swarmPrompt('user_1', 'ses_swarm_mock', 'Start work', [], { agentId: 'ag_coord' });
  assert.deepEqual(calls[2], {
    method: METHODS.SESSION_PROMPT,
    params: {
      session_id: 'ses_swarm_mock',
      text: 'Start work',
      agent_id: 'ag_coord',
    },
  });

  const received = [];
  const closed = [];
  const unsub = bridge.subscribeSwarm(
    'user_1',
    'ses_swarm_mock',
    (frame) => received.push(frame),
    (err) => closed.push(err)
  );

  // Simulate notifications for another session and for our session.
  fakeClient._consume(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session.event',
    params: { session_id: 'ses_other', seq: 1, ts_ms: 1, type: EVENTS.BOARD_POSTED },
  }) + '\n');
  fakeClient._consume(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session.event',
    params: { session_id: 'ses_swarm_mock', seq: 2, ts_ms: 2, type: EVENTS.BOARD_POSTED },
  }) + '\n');

  assert.equal(received.length, 1);
  assert.equal(received[0].session_id, 'ses_swarm_mock');

  fakeClient._close(new Error('daemon exited'));
  assert.equal(closed.length, 1);
  assert.equal(closed[0].message, 'daemon exited');
  unsub();
  unsub();
});
