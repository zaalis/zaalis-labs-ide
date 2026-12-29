'use strict';
// Exercise the installed HTTP paths on disposable data and a loopback model.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const readline = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const dist = path.resolve(__dirname, '../native/dist');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-context-'));
const root = path.join(temp, 'project');
fs.mkdirSync(root);
const requests = [];
let originalTools, allTools;
const model = http.createServer(async (req, res) => {
  let raw = '';
  for await (const part of req) raw += part;
  if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['tools'], model_info: { 'fixture.context_length': 65536 } }));
  if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end();
  const body = JSON.parse(raw);
  requests.push(body);
  const load = body.messages.at(-1)?.content === 'Catalogue complet';
  const names = load && body.messages[0].content.match(/Outils supplémentaires disponibles : ([^.]+)\./)?.[1].split(', ');
  const delta = names ? { tool_calls: names.map((name, index) => ({
    index, id: 'tool' + index, type: 'function', function: { name: 'tool_describe', arguments: JSON.stringify({ name }) }
  })) } : { content: 'Réponse de contrôle' };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: names ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 120, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 75 } } }) + '\n\ndata: [DONE]\n\n');
});
async function terminal(port, cookie) {
  const config = path.join(temp, 'terminal');
  fs.mkdirSync(config);
  fs.writeFileSync(path.join(config, 'session.json'), JSON.stringify({ cookie, model: 'local', submodel: 'fixture' }));
  const child = spawn(path.join(dist, 'zaalis-terminal.exe'), ['--acp'], {
    env: { ...process.env, ZAALIS_CLI_CONFIG_DIR: config, ZAALIS_PORT: String(port) }, windowsHide: true
  });
  const timer = setTimeout(() => child.kill(), 30000);
  const packets = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function call(id, method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    let text = '';
    for (;;) {
      const packet = JSON.parse((await packets.next()).value);
      if (packet.error) throw new Error(packet.error.message);
      if (packet.id === id) return { ...packet.result, text };
      text += packet.params?.update?.content?.text || '';
    }
  }
  try {
    assert.equal((await call(1, 'initialize', { protocolVersion: 1 })).protocolVersion, 1);
    const { sessionId } = await call(2, 'session/new', { cwd: root, mcpServers: [] });
    const prompt = (id, text) => call(id, 'session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    assert.equal((await prompt(3, 'Question ACP')).text, 'Réponse de contrôle');
    assert.equal((await prompt(4, 'Suite ACP')).stopReason, 'end_turn');
    assert.ok(requests.at(-1).messages.some(m => m.content === 'Question ACP'));
    const count = requests.length;
    assert.match((await prompt(5, '/compact')).text, /Historique estimé/);
    assert.equal(requests.length, count);
    console.log(JSON.stringify({ acp: 'ok', prompts: 2, compactModelCalls: 0 }));
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
  }
}
async function run(baseline) {
  requests.length = 0;
  const port = http.createServer().listen(0, '127.0.0.1');
  await once(port, 'listening');
  const number = port.address().port;
  await new Promise(resolve => port.close(resolve));
  const env = { ...process.env, ZAALIS_DATA_DIR: path.join(temp, baseline ? 'before' : 'after'),
    ZAALIS_PORT: String(number), ZAALIS_RUST_CORE: 'on', ZAALIS_AGENTD_PATH: baseline || path.join(dist, 'zaalis-agentd.exe') };
  const child = spawn(path.join(dist, 'zaalis-server.exe'), [], { cwd: dist, windowsHide: true, env, stdio: 'ignore' });
  const base = 'http://127.0.0.1:' + number;
  try {
    for (let i = 0; i < 160; i++) {
      if (child.exitCode !== null) throw new Error('Démarrage impossible');
      try { if ((await fetch(base)).ok) break; } catch {}
      await delay(100);
    }
    const headers = { 'content-type': 'application/json' };
    const call = async (route, body, method = 'POST') => {
      const r = await fetch(base + route, { headers, method, body: JSON.stringify(body), signal: AbortSignal.timeout(25000) });
      const result = await r.json();
      assert.equal(r.status, 200, result.error);
      if (r.headers.has('set-cookie')) headers.cookie = r.headers.get('set-cookie').split(';')[0];
      return result;
    };
    await call('/api/auth/register', { email: 'test@zaalis.local', password: 'password123' });
    await call('/api/config', { config: { ollamaUrl: 'http://127.0.0.1:' + model.address().port } }, 'PUT');
    const history = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: i ? 'exemple '.repeat(225) : 'Garder le français' }));
    const options = { model: 'local', submodel: 'fixture', root, permissionMode: 'read-only' };
    const first = await call('/api/agent-chat', { ...options, history, message: 'Contrôle' });
    assert.ok(first.sessionId);
    let compact;
    if (!baseline) {
      compact = await call('/api/rust-core/compact', { sessionId: first.sessionId });
      assert.equal(compact.changed, 1);
    }
    const follow = await call('/api/agent-chat', { ...options, sessionId: first.sessionId, message: 'Suite' });
    assert.equal(follow.sessionId, first.sessionId);
    assert.equal(follow.usage.turnCached, 75);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].messages.at(-1).content, 'Suite');
    assert.ok(requests[1].messages.some(m => m.content === 'Garder le français'));
    const active = requests[0].tools.map(t => t.function.name);
    const described = requests[0].messages[0].content.match(/Outils supplémentaires disponibles : ([^.]+)\./);
    if (baseline) originalTools = [...active, ...(described?.[1].split(', ') || [])];
    else if (originalTools) {
      assert.ok(described);
      // The new version may have more tools, never fewer.
      allTools = [...active, ...described[1].split(', ')].sort();
      assert.deepEqual(originalTools.filter(name => !allTools.includes(name)), []);
      console.log(JSON.stringify({ added: allTools.filter(name => !originalTools.includes(name)) }));
    }
    const bytes = r => Buffer.byteLength(JSON.stringify(r));
    console.log(JSON.stringify({ baseline: !!baseline, first: bytes(requests[0]), next: bytes(requests[1]), schemas: requests[0].tools.length, compact }));
    if (!baseline && originalTools) {
      await call('/api/agent-chat', { ...options, message: 'Catalogue complet' });
      const last = requests.at(-1);
      assert.deepEqual(last.tools.map(t => t.function.name).sort(), allTools);
      const descriptions = last.messages.filter(m => m.role === 'tool');
      assert.equal(descriptions.length, allTools.length - active.length);
      for (const item of descriptions) assert.match(item.content, /"status":"ok"/);
      console.log(JSON.stringify({ described: descriptions.length, available: last.tools.length }));
    }
    if (!baseline) {
      await terminal(number, headers.cookie);
      const team = ['worker', 'lead'].map(name => ({
        role: { name, label: name, mutating: false },
        model: { provider: 'local', model: 'fixture' },
        permissions: { mode: 'read-only' }, depends_on: name === 'lead' ? ['worker'] : [], may_spawn: false
      }));
      const teamSession = await call('/api/rust-agent-team', { ...options, history, team, message: 'Contrôle en équipe' });
      assert.ok(teamSession.sessionId && teamSession.sessionId !== first.sessionId);
      const teamSize = await call('/api/rust-core/compact', { sessionId: teamSession.sessionId });
      assert.ok(teamSize.after < teamSize.before);
      const next = await call('/api/rust-agent-team', { ...options, team, sessionId: teamSession.sessionId, message: 'Suite équipe' });
      assert.equal(next.sessionId, teamSession.sessionId);
      assert.ok(requests.at(-1).messages.some(m => m.content === 'Garder le français'));
      console.log(JSON.stringify({ teamSize, resumed: true }));
    }
  } finally {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
  }
}
(async () => {
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  if (process.argv[2]) await run(fs.realpathSync(process.argv[2]));
  await run();
})().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => {
  model.close();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
});
