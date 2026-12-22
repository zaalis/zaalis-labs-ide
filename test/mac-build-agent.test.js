'use strict';
// Step 6: an AI agent builds on the Mac. The real server and the real Rust
// core, with a scripted model and the pretend Mac.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { posix } = require('./helpers/fake-mac');
const { findAgentd } = require('../src/agent/rust-agent-bridge');
const root = path.join(__dirname, '..');
const skip = !posix ? 'the pretend Mac needs a POSIX system' : findAgentd(root) ? false : 'the Rust core is not built';

// Calls status, start with the digest it was given, then wait until the end.
function model(seen) {
  return http.createServer(async (request, response) => {
    if (request.method === 'GET') { response.setHeader('content-type', 'application/json'); return response.end(JSON.stringify({ data: [{ id: 'fixture' }] })); }
    let text = ''; for await (const part of request) text += part;
    const { messages = [], tools = [] } = JSON.parse(text);
    seen.tools = tools.map((tool) => tool.function?.name);
    seen.system = messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n');
    const answers = messages.slice(messages.findLastIndex((message) => message.role === 'user') + 1).filter((message) => message.role === 'tool').map((message) => String(message.content));
    seen.answers = answers;
    const last = answers.at(-1) || '', digest = /"digest":\s*"([0-9a-f]{64})"/.exec(answers[0] || '')?.[1];
    let call = null;
    if (!answers.length) call = { action: 'status' };
    else if (answers.length === 1) call = { action: 'start', digest: seen.forged || digest };
    else if (/"status":\s*"ok"/.test(last) && !/"state":\s*"(done|failed|denied|stopped)"/.test(last) && answers.length < 9) call = { action: 'wait', waitMs: 10000 };
    const delta = call ? { tool_calls: [{ index: 0, id: 'call_' + answers.length, type: 'function', function: { name: 'mac_build', arguments: JSON.stringify(call) } }] } : { content: 'Terminé.' };
    response.setHeader('content-type', 'text/event-stream');
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
}

test('an agent builds on the Mac under the rules of its mode', { skip, timeout: 100000 }, async (t) => {
  const seen = {}, provider = model(seen); await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const port = 37100 + Math.floor(Math.random() * 800), base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(__dirname, 'fixtures/mac-build-server.js'), 'arm64', String(port)], { cwd: root, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ZAALIS_RUST_CORE: 'on' } });
  t.after(() => { server.kill(); provider.close(); provider.closeAllConnections(); });
  let output = ''; server.stdout.on('data', (part) => { output += part; });
  for (let i = 0; i < 200 && !/Server running/.test(output); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  const { project } = JSON.parse(output.split('\n')[0]);
  const joined = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'agent@local.invalid', password: 'password123' }) });
  const headers = { 'content-type': 'application/json', cookie: joined.headers.getSetCookie().map((item) => item.split(';')[0]).join('; ') };
  const api = async (url, method = 'GET', body) => { const response = await fetch(base + url, { method, headers, body: body && JSON.stringify(body) }); assert.equal(response.status, 200, `${url} ${await response.clone().text()}`); return response.json(); };
  await api('/api/compat/keys', 'PUT', { keys: { custom: 'sk-fixture-mac-0123456789' }, baseUrls: { custom: `http://127.0.0.1:${provider.address().port}/v1` } });
  // One turn; `answer` replies to the questions of the core.
  const turn = async (mode, answer) => {
    const asked = [], response = await fetch(base + '/api/agent-chat', { method: 'POST', headers, body: JSON.stringify({ model: 'compat:custom', submodel: 'fixture', permissionMode: mode, root: project, message: 'Compile sur mon Mac', stream: true }) });
    const decoder = new TextDecoder(); let rest = '', all = '';
    for await (const part of response.body) {
      rest += decoder.decode(part, { stream: true }); const lines = rest.split('\n'); rest = lines.pop();
      for (const line of lines) {
        all += line + '\n';
        let event; try { event = JSON.parse(line.replace(/^data: /, '')); } catch { continue; }
        event = event.event || event;
        if (event.type !== 'permission_required') continue;
        asked.push(event); assert.ok(answer !== undefined, 'nothing had to be asked: ' + line);
        await api('/api/rust-core/decision', 'POST', { sessionId: event.sessionId, requestId: event.requestId, kind: 'permission', allow: answer, scope: 'once' });
      }
    }
    return { asked, all };
  };
  const runs = async () => (await api('/api/mac-build?root=' + encodeURIComponent(project))).runs;

  await turn('auto'); assert.ok(!seen.tools.includes('mac_build'), 'no Mac: no tool');
  const { hostKey } = await api('/api/mac-build/inspect', 'POST', { address: '127.0.0.1' });
  await api('/api/mac-build/settings', 'PUT', { trigger: 'manual' });
  await api('/api/mac-build/macs', 'POST', { address: '127.0.0.1', user: 'marie', password: 'mot de passe', hostKey });

  // Autonomous, but this project was never approved: the question comes, with the exact command.
  let done = await turn('auto', false);
  assert.ok(seen.tools.includes('mac_build')); assert.match(seen.system, /mac_build status/);
  assert.equal(done.asked.length, 1); assert.match(JSON.stringify(done.asked[0]), /étape \$i sur 8/);
  assert.equal((await runs()).length, 0, 'refused: nothing ran');
  done = await turn('auto', true);
  assert.equal(done.asked.length, 1); assert.match(seen.answers.at(-1), /"state":\s*"done"/); assert.match(seen.answers.at(-1), /Mon App\.dmg/);
  assert.deepEqual((await runs()).map((run) => [run.state, run.trigger]), [['done', 'agent']]);

  // Bypass asks nothing; a digest the IDE did not give starts nothing.
  await turn('bypass'); assert.equal((await runs()).length, 2);
  seen.forged = 'f'.repeat(64); await turn('bypass'); assert.equal((await runs()).length, 2); assert.match(seen.answers.at(-1), /status/);
});
