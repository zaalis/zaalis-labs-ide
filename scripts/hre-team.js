'use strict';
// Live, opt-in. No provider fixture. Connect only to a local llama-server.
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { RustAgentBridge } = require('../src/agent/rust-agent-bridge');
const science = require('../src/hre/session');
async function run() {
  const base = path.resolve(__dirname, '..');
  fs.mkdirSync(path.join(base, '.tmp'), { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(base, '.tmp/hre-team-'));
  const root = path.join(dataDir, 'project');
  fs.mkdirSync(root);
  const bridge = new RustAgentBridge({ baseDir: base, dataDir, enabled: true });
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const reply = await science.rpc(req.headers.authorization?.slice(7), JSON.parse(raw));
    res.writeHead(reply ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const signal = AbortSignal.timeout(105000);
  const events = [];
  const session = science.open({ user: 'test', dataDir, root, port: server.address().port, signal,
    emit: e => { events.push(e); console.log(e.phase, e.name, e.error || e.id); } });
  try {
    const model = { provider: 'compat', model: 'localhre::qwen3' };
    const message = 'Compare hydrogen ionization by atom and radial. Return energy in eV, error in ppm and experiment id per calculation. /no_think';
    const team = science.scienceTeam(['worker_0_local', 'lead'].map(name => ({
      role: { name, label: name, instructions: '', mutating: false }, model, permissions: { mode: 'read-only' },
    })), message);
    const result = await bridge.run({ userId: 'test', keys: {}, root, isolatedTurn: true, signal, message, team,
      permissionMode: 'read-only', language: 'en', systemPrompt: science.prompt(true), mcpServers: [session.server],
      runtimeConfig: { compatEndpoints: [{ id: 'localhre', base_url: 'http://127.0.0.1:18479/v1', key: 'local' }] } }, e => {
      if (e.type === 'permission_required') {
        const allow = /^hre:(atom|radial)$/.test(e.target);
        bridge.decide('test', { ...e, kind: 'permission', allow }).catch(console.error);
      }
      if (e.type === 'tool_started') console.log(e.tool, JSON.stringify(e.input).slice(0, 170));
      if (e.type === 'rust_event' && ['agent_completed', 'agent_failed', 'provider_error'].includes(e.event.type)) {
        events.push(e.event); console.log(e.event.type, JSON.stringify(e.event).slice(0, 420));
      }
    });
    fs.writeFileSync(path.join(dataDir, 'trace.json'), JSON.stringify({ message, events, result }, null, 2));
    console.log(dataDir, result.error || result.response.slice(0, 600));
    const calls = result.toolResults.filter(t => t.tool === 'mcp' && !t.error && !t.blocked);
    if (events.some(e => e.report?.partial_reason || e.type === 'agent_failed') ||
        new Set(calls.map(c => c.agentId)).size < 2 || !['atom', 'radial'].every(name => events.some(e => e.phase === 'done' && e.name === name))) throw Error('Two-agent verification incomplete');
  } finally { session.close(); server.closeAllConnections(); server.close(); await bridge.close(); }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
