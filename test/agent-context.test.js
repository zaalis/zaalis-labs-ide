'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgent } = require('../src/cli/acp');
const { MemoryStore } = require('../src/services/memory-store');
const { buildPrompt } = require('../src/accounts/claude-code');
const { RustAgentBridge } = require('../src/agent/rust-agent-bridge');

test('consolidated recall retains original notes, project scope and distinct content', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-recall-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new MemoryStore(dir);
  for (const [root, content] of [['a','composer build'], ['a','composer build'], ['a','composer test'], ['b','composer secret']]) {
    store.save('demo', { root, title: 'composer', content });
  }
  const recall = store.recall('demo', 'a', 'composer');
  assert.equal(recall.split('composer build').length, 2);
  assert.match(recall, /composer test/);
  assert.doesNotMatch(recall, /secret/);
  assert.equal(store.list('demo').length, 4);
});

test('a memory enters a session once, and again after a compaction or in another session', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-known-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { CorrectionMemory } = require('../src/agent/correction-memory');
  const corrections = new CorrectionMemory(dir);
  const saved = corrections.save('demo', dir, { problem: 'composer build échoue', summary: 'Vider le cache', status: 'verified' });
  const bridge = new RustAgentBridge({ baseDir: process.cwd(), dataDir: dir, memory: corrections });
  let sent, reply;
  bridge._run = async options => { sent = options.message; return { response: 'ok', toolResults: [], ...reply }; };
  const ask = async (sessionId, contextCompactions = 0, answeredBy = sessionId || 's1') => {
    reply = { sessionId: answeredBy, usage: { contextCompactions } };
    await bridge.run({ userId: 'demo', root: dir, message: 'composer build', sessionId }, () => {});
    return sent.includes('Vider le cache');
  };
  assert.equal(await ask(undefined), true);
  assert.equal(await ask('s1'), false, 'already in the conversation');
  corrections.save('demo', dir, { id: saved.id, summary: 'Vider le cache puis relancer', updatedAt: Date.now() });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(await ask('s2'), true, 'another session does not have it');
  assert.equal(await ask('s2'), false);
  await ask('s2', 1);
  assert.equal(await ask('s2', 1), true, 'compacted: it may be gone');
  assert.equal(await ask('s2', 1, 's3'), false);
  assert.equal(await ask('s3'), true, 'the core opened a new session');
});

test('Claude prefix independent of registry enumeration and current user message', () => {
  const tools = ['write', 'read'].map(name => ({ name }));
  const prefix = (list, text) => buildPrompt({ tools: list, messages: [{ role: 'user', content: text }] }).split('<conversation>')[0];
  assert.equal(prefix(tools, 'un'), prefix([...tools].reverse(), 'deux'));
  assert.equal(tools[0].name, 'write');
});

test('manual compaction refuses another owner and an active session', async () => {
  const bridge = new RustAgentBridge({ baseDir: process.cwd(), dataDir: os.tmpdir() });
  bridge.knownSessions.set('id', { userId: 'owner', client: { request: async method => method } });
  await assert.rejects(bridge.compact('other', 'id'), { status: 404 });
  assert.equal(await bridge.compact('owner', 'id'), 'session.compact');
  bridge.sessions.set('id', {});
  await assert.rejects(bridge.compact('owner', 'id'), { status: 409 });
});

async function connected(stream) {
  const out = [], posts = [];
  const agent = createAgent({ send: packet => out.push(packet), stream, version: 'test', model: 'compat:nvidia',
    post: async (route, data) => { posts.push({ route, data }); return {}; } });
  const call = (id, method, params) => agent.accept({ id, method, params });
  await call(0, 'session/new', { cwd: process.cwd() });
  assert.equal(out.pop().error.code, -32600);
  await call(1, 'initialize', { protocolVersion: 1 });
  assert.equal(out.pop().result.protocolVersion, 1);
  await call(2, 'session/new', { cwd: process.cwd(), mcpServers: [] });
  const { sessionId } = out.pop().result;
  return { agent, call, out, posts, sessionId, prompt: () => call(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'bonjour' }] }) };
}

test('ACP streams text, preserves session, rejects unrecognized permission answers', async () => {
  let round = 0;
  const state = await connected(async (body, emit) => {
    assert.equal(body.permissionMode, 'supervised');
    if (round++) assert.equal(body.sessionId, 'native');
    emit({ type: 'run_started', sessionId: 'native' });
    emit({ type: 'permission_required', sessionId: 'native', requestId: 'req', summary: 'run' });
    await state.agent.accept({ id: state.out.at(-1).id, result: { outcome: { outcome: 'selected', optionId: 'unknown' } } });
    emit({ type: 'tool_started', id: 'tool', tool: 'read' });
    emit({ type: 'tool_done', id: 'tool' });
    emit({ type: 'text_delta', text: 'Bonjour' });
    return { status: 200, json: { response: 'Bonjour' } };
  });
  await state.prompt();
  await state.prompt();
  assert.equal(state.out.at(-1).result.stopReason, 'end_turn');
  assert.equal(state.out.filter(p => p.params?.update?.content?.text === 'Bonjour').length, 2);
  assert.equal(state.posts[0].data.allow, false);
  assert.equal(state.out.filter(p => p.params?.update?.sessionUpdate === 'tool_call_update').length, 2);
  state.agent.close();
});

test('ACP cancellation aborts the active request and returns cancelled', async () => {
  const state = await connected((body, emit, signal) => new Promise((resolve, reject) => {
    emit({ type: 'run_started', sessionId: 'native' });
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  }));
  const pending = state.prompt();
  await state.call(undefined, 'session/cancel', { sessionId: state.sessionId });
  await pending;
  assert.equal(state.out.at(-1).result.stopReason, 'cancelled');
  assert.equal(state.posts[0].route, '/api/agent-runs/native/cancel');
});

test('Chat and Agents compact only their active session and leave the visible transcript intact', async () => {
  const vm = require('node:vm');
  const script = name => fs.readFileSync(path.join(__dirname, '../interface/script', name), 'utf8');
  const chat = script('ai-chat.js'), agents = script('ai-agents.js');
  const calls = [], notices = [];
  const context = vm.createContext({
    state: { language: 'fr', currentConvId: 1, currentAgentConvId: 2, chatHistory: ['original'],
      conversations: [{ id: 1, sessionId: 'chat' }], agentConversations: [{ id: 2, sessionId: 'team' }] },
    fetch: async (url, opts) => {
      assert.equal(url, '/api/rust-core/compact');
      calls.push(JSON.parse(opts.body).sessionId);
      return { ok: true, json: async () => ({ changed: 1, before: 600, after: 300 }) };
    },
    $: selector => selector, addMsg: selector => notices.push(selector), resetContextMeasure() {}
  });
  const extract = (source, name) => {
    const start = source.indexOf('async function ' + name + '(');
    assert.ok(start >= 0);
    return source.slice(start, source.indexOf('\n}', start) + 2);
  };
  vm.runInContext(extract(chat, 'compactContext') + '\n' + extract(agents, 'sendAgentTask'), context);
  await context.compactContext('local', 'fixture');
  assert.equal(calls.length, 0);
  await context.compactContext('local', 'fixture', { force: true });
  await context.sendAgentTask('/compact');
  context.state.currentAgentConvId = null;
  await context.sendAgentTask('/compact');
  assert.deepEqual(calls, ['chat', 'team']);
  assert.deepEqual(notices, ['#chat-messages', '#agents-log', '#agents-log']);
  assert.deepEqual(context.state.chatHistory, ['original']);
});
