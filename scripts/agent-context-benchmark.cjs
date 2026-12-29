'use strict';
// A reproducible offline comparison. Only loopback endpoints and generated
// fixtures. Never equate serialized bytes or synthetic usage with billed tokens.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { RustAgentBridge } = require('../src/agent/rust-agent-bridge');

async function measure(executable, scenario) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-benchmark-'));
  const root = path.join(temp, 'workspace');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'fixture.txt'), Array.from({ length: 180 }, (_, i) => 'ligne ' + (i + 1)).join('\n'));
  const bridge = new RustAgentBridge({ baseDir: process.cwd(), dataDir: path.join(temp, 'data') });
  if (executable) bridge.executable = fs.realpathSync(executable);
  const requests = [];
  let summaries = 0;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    requests.push(body);
    const n = requests.length;
    if (scenario === 'overflow' && n === 1) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'context_length_exceeded' } }));
      return;
    }
    const summary = body.messages[0].content.includes('[GOAL]') && !body.tools?.length;
    const action = scenario === 'discover' ? [['tool_describe', { name: 'tree' }], ['tree', {}]][n - 1 + Number(!!executable)]
      : scenario === 'read' && n <= 2 ? ['read', { path: 'fixture.txt' }] : null;
    const text = summary ? (++summaries === 1 ? 'inutile' :
      '[GOAL] Garder le français et la règle initiale [DONE] Contrôle du fichier de démonstration terminé [FILES] fixture.txt reste inchangé [NEXT] Continuer les tests de la session en cours.') : 'OK';
    const delta = action ? { tool_calls: [{ index: 0, id: 'id' + n, type: 'function',
      function: { name: action[0], arguments: JSON.stringify(action[1]) } }] } : { content: text };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: action ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 75 } } }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const history = ['long', 'manual', 'overflow'].includes(scenario) ? Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: i === 0 ? 'Garder le français' : 'fixture.txt ' + 'exemple '.repeat(225)
    })) : [];
    const options = { userId: 'fixture', root, model: 'compat', submodel: 'bench::fixture',
      message: 'Contrôle du fichier', permissionMode: 'read-only', history,
      modelCapabilities: { max_context: scenario === 'long' ? 25000 : 128000 },
      runtimeConfig: { compatEndpoints: [{ id: 'bench', base_url: 'http://127.0.0.1:' + server.address().port + '/v1', key: 'test' }] },
      signal: AbortSignal.timeout(30000) };
    const result = await bridge.run(options, () => {});
    assert.equal(result.response, 'OK');
    const entry = bridge.knownSessions.get(result.sessionId);
    const { tools } = await entry.client.request('tools.list', { session_id: result.sessionId });
    const first = requests.find(r => r.tools?.length);
    const active = first.tools.map(t => t.function.name);
    const registry = tools.map(t => t.name).sort();
    for (const name of registry) assert.ok(active.includes(name) || first.messages[0].content.includes(name), 'Outil manquant ' + name);
    if (scenario === 'discover') {
      assert.equal(active.includes('tree'), !!executable);
      assert.ok(requests.at(-1).tools.some(t => t.function.name === 'tree'));
      assert.ok(requests.at(-1).messages.at(-1).content.includes('fixture.txt'));
    }
    if (scenario === 'read') {
      assert.match(requests[1].messages.at(-1).content, /ligne 77/);
      assert.match(requests[2].messages.at(-1).content, /identique/);
      const follow = await bridge.run({ ...options, sessionId: result.sessionId, message: 'Suite' }, () => {});
      assert.equal(follow.usage.turnCached, 75);
      assert.equal(requests[3].messages.filter(m => m.content === options.message).length, 1);
    }
    if (scenario === 'long' && !executable) {
      assert.equal(summaries, 2);
      if (process.env.ZAALIS_COMPACTION_MODEL === 'bench::economy') {
        assert.equal(requests[0].model, 'economy');
        assert.equal(first.model, 'fixture');
      }
      assert.ok(first.messages.some(m => m.content.includes('[NEXT]')));
      assert.equal(first.messages.at(-1).content, options.message);
      assert.equal(first.messages[1].content, history[0].content);
    }
    if (scenario === 'manual') {
      const saved = await bridge.compact(options.userId, result.sessionId);
      assert.equal(saved.changed, 1);
      assert.ok(saved.after < saved.before);
      assert.equal(requests.length, 1);
    }
    if (scenario === 'overflow') {
      assert.equal(requests.length, 2);
      assert.ok(requests[1].messages.length < first.messages.length);
      assert.equal(requests[1].messages.at(-1).content, options.message);
      assert.equal(requests[1].messages[1].content, history[0].content);
    }
    if (scenario === 'long' || scenario === 'manual') {
      for (let i = 1; i <= 4; i++) {
        await bridge.run({ ...options, sessionId: result.sessionId, message: 'Suite ' + i }, () => {});
        const messages = requests.at(-1).messages;
        assert.equal(messages[1].content, history[0].content);
        assert.equal(messages.at(-1).content, 'Suite ' + i);
      }
      if (scenario === 'manual') assert.ok(requests[1].messages.length < first.messages.length);
    }
    const size = value => Buffer.byteLength(JSON.stringify(value));
    return { scenario, registered: registry.length, schemas: active.length, schemaBytes: size(first.tools),
      firstBytes: size(first), lastBytes: size(requests.at(-1)), totalBytes: requests.reduce((n, r) => n + size(r), 0), summaries, registry };
  } finally {
    await bridge.close();
    server.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function main() {
  const baseline = process.argv[2];
  for (const scenario of ['read', 'discover', 'long', 'manual', 'overflow']) {
    const before = baseline && !['manual', 'overflow'].includes(scenario) ? await measure(baseline, scenario) : undefined;
    const after = await measure(null, scenario);
    if (before) assert.deepEqual(after.registry, before.registry);
    console.log(JSON.stringify({ before, after }, (key, value) => key === 'registry' ? undefined : value));
  }
}
if (require.main === module) main().catch(err => { console.error(err); process.exitCode = 1; });
module.exports = { measure };

