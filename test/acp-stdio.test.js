'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

test('terminal ACP stdio with a local streaming server', { timeout: 15000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-stdio-'));
  const server = http.createServer(async (req, res) => {
    if (req.url === '/api/auth/me') return res.end(JSON.stringify({ authenticated: true }));
    assert.equal(req.url, '/api/agent-chat');
    let body = '';
    for await (const chunk of req) body += chunk;
    assert.equal(JSON.parse(body).message, 'question');
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    for (const packet of [{ type: 'run_started', sessionId: 'native' }, { type: 'rust_event', event: { type: 'text_delta', text: 'réponse' } },
      { type: 'done', result: { response: 'réponse', sessionId: 'native' } }]) res.write(JSON.stringify(packet) + '\n');
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const binary = process.env.ZAALIS_TEST_TERMINAL;
  const child = spawn(binary || process.execPath, binary ? ['--acp'] : ['src/app/cli.js', '--acp'], {
    env: { ...process.env, ZAALIS_PORT: String(server.address().port), ZAALIS_CLI_CONFIG_DIR: dir }, windowsHide: true
  });
  t.after(() => { child.kill(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const reader = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const next = async () => JSON.parse((await reader.next()).value);
  send(1, 'initialize', { protocolVersion: 1 });
  assert.equal((await next()).result.protocolVersion, 1);
  send(2, 'session/new', { cwd: dir, mcpServers: [] });
  const { sessionId } = (await next()).result;
  send(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'question' }] });
  assert.equal((await next()).params.update.content.text, 'réponse');
  assert.equal((await next()).result.stopReason, 'end_turn');
  child.stdin.end();
});
