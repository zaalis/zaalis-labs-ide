'use strict';

// « Envoyer maintenant » (lot 2): an instruction given while the agent works
// reaches it before its next round, without restarting the task. The real
// server and Rust core run against a scripted model and a desktop double.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const exe = process.platform === 'win32' ? 'zaalis-agentd.exe' : 'zaalis-agentd';
const AGENTD = ['debug', 'release'].map((profile) => path.join(ROOT, 'rust', 'target', profile, exe))
  .filter((file) => fs.existsSync(file)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
const skip = !AGENTD && 'zaalis-agentd is not built';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function listen(server) { return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))); }
async function readJson(req) { const chunks = []; for await (const chunk of req) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString() || '{}'); }
const sse = (res, delta, finish) => {
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
  if (finish) { res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`); res.end('data: [DONE]\n\n'); }
};
const toolCall = (name, args, id) => ({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const allText = (body) => JSON.stringify(body.messages || []);

// Starts the server against `script(requestIndex, body, res)`; returns helpers.
async function harness(t, script) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-steer-test-'));
  const requests = [];
  const provider = http.createServer(async (req, res) => {
    if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: [{ id: 'fixture' }] })); }
    const body = await readJson(req);
    requests.push({ at: Date.now(), body });
    res.setHeader('content-type', 'text/event-stream');
    await script(requests.length, body, res, req);
  });
  const gestures = [];
  const bridge = http.createServer(async (req, res) => {
    const body = await readJson(req);
    gestures.push({ at: Date.now(), action: body.action });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body.action === 'status' ? { ok: true, accessibility: true, screenRecording: true } : { ok: true }));
  });
  const providerPort = await listen(provider);
  const bridgePort = await listen(bridge);
  const port = 35900 + Math.floor(Math.random() * 500);
  const server = spawn(process.execPath, ['src/app/server.js'], { cwd: ROOT, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, ZAALIS_PORT: String(port), ZAALIS_DATA_DIR: path.join(temp, 'data'), ZAALIS_RUST_CORE: 'on', ZAALIS_AGENTD_PATH: AGENTD,
      ZAALIS_COMPUTER_BRIDGE_URL: `http://127.0.0.1:${bridgePort}`, ZAALIS_COMPUTER_BRIDGE_SECRET: 'test-bridge-secret-0123456789abcdef' } });
  t.after(async () => {
    server.kill(); provider.close(); bridge.close();
    await sleep(300);
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
  });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 200; attempt++) {
    try { if ((await fetch(base)).ok) break; } catch {}
    await sleep(50);
  }
  const registration = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'steer@zaalis.local', password: 'password123' }) });
  const headers = { cookie: registration.headers.get('set-cookie').split(';')[0], 'content-type': 'application/json' };
  await fetch(base + '/api/compat/keys', { method: 'PUT', headers, body: JSON.stringify({ keys: { custom: 'sk-fixture-steer-0123456789' }, baseUrls: { custom: `http://127.0.0.1:${providerPort}/v1` } }) });
  // Runs one turn in streaming mode; `frames` fills as the core reports.
  const frames = [];
  const turn = (extra = {}) => fetch(base + '/api/agent-chat', { method: 'POST', headers: { ...headers, accept: 'application/x-ndjson' },
    body: JSON.stringify({ model: 'compat:custom', submodel: 'fixture', permissionMode: 'auto', message: 'Fais la tâche.', stream: true, ...extra }) })
    .then(async (response) => {
      const reader = response.body.getReader();
      let buffer = '', done = null;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += Buffer.from(chunk.value).toString();
        const lines = buffer.split('\n'); buffer = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const event = JSON.parse(line);
          if (event.type === 'rust_event' && event.event) frames.push({ at: Date.now(), ...event.event });
          if (event.type === 'done') done = event.result;
          if (event.type === 'error') done = { error: event.error };
        }
      }
      return done;
    });
  const sessionId = async () => {
    for (let attempt = 0; attempt < 200; attempt++) { const frame = frames.find((item) => item.session_id); if (frame) return frame.session_id; await sleep(25); }
    throw new Error('no session id');
  };
  const steer = (body) => fetch(base + '/api/agent-steer', { method: 'POST', headers, body: JSON.stringify(body) }).then((response) => response.json());
  return { requests, gestures, frames, turn, sessionId, steer, base, headers };
}

test('a non-urgent instruction reaches the agent after its tool, in the same turn', { skip, timeout: 60000 }, async (t) => {
  let release;
  const toolDone = new Promise((resolve) => { release = resolve; });
  const h = await harness(t, async (index, body, res) => {
    if (index === 1) return sse(res, toolCall('run', { command: process.platform === 'win32' ? 'ping -n 3 127.0.0.1 > NUL' : 'sleep 2' }, 'call_1'), 'tool_calls');
    release();
    sse(res, { content: allText(body).includes('plus lentement') ? 'Compris, je ralentis.' : 'Terminé sans consigne.' }, 'stop');
  });
  const running = h.turn();
  const sessionId = await h.sessionId();
  // While the command runs.
  const queued = await h.steer({ sessionId, text: 'plus lentement', id: 'steer-1' });
  assert.equal(queued.queued, true);
  const result = await running;
  await toolDone;
  assert.equal(result.response, 'Compris, je ralentis.');
  // One turn, one prompt: the task was not restarted.
  assert.equal(h.requests.length, 2);
  const second = h.requests[1].body.messages;
  assert.equal(second.filter((message) => message.role === 'user' && String(JSON.stringify(message.content)).includes('Fais la tâche.')).length, 1);
  // The instruction comes after the tool result.
  const toolIndex = second.findIndex((message) => message.role === 'tool');
  const steerIndex = second.findIndex((message) => message.role === 'user' && String(JSON.stringify(message.content)).includes('plus lentement'));
  assert.ok(toolIndex >= 0 && steerIndex > toolIndex, JSON.stringify(second.map((message) => message.role)));
  const applied = h.frames.find((frame) => frame.type === 'steer_applied');
  assert.deepEqual([applied.id, applied.text, applied.urgent], ['steer-1', 'plus lentement', false]);
});

test('an urgent instruction cuts the model short and is answered at once', { skip, timeout: 60000 }, async (t) => {
  let cut = null;
  const h = await harness(t, async (index, body, res, req) => {
    if (index === 1) {
      // A long answer, one word every 150 ms for 10 s, unless cut.
      // The core dropping the connection before the answer ended.
      res.on('close', () => { if (!res.writableEnded) cut = Date.now(); });
      for (let i = 0; i < 66 && !cut && !res.destroyed; i++) { sse(res, { content: `mot${i} ` }); await sleep(150); }
      if (!res.destroyed) sse(res, {}, 'stop');
      return;
    }
    sse(res, { content: allText(body).includes('arrête de parler') ? 'D’accord.' : 'Sans consigne.' }, 'stop');
  });
  const running = h.turn();
  const sessionId = await h.sessionId();
  for (let attempt = 0; attempt < 100 && !h.frames.some((frame) => frame.type === 'text_delta'); attempt++) await sleep(25);
  const sent = Date.now();
  await h.steer({ sessionId, text: 'arrête de parler', urgent: true, id: 'u-1' });
  const result = await running;
  // The turn's text is everything the user saw: the cut-off start, then the
  // answer to the instruction.
  assert.match(result.response, /^mot0 [\s\S]*D’accord\.$/);
  assert.ok(!/mot60/.test(result.response), 'the long answer did not run to its end');
  assert.ok(cut && cut - sent < 1500, `the model stream was cut ${cut && cut - sent} ms after the instruction`);
  assert.ok(h.requests[1].at - sent < 2000, 'the next round started at once');
  // What the model had said is kept, marked as interrupted.
  const assistant = h.requests[1].body.messages.find((message) => message.role === 'assistant');
  assert.match(String(assistant.content), /mot0 .*\[interrompu par l'utilisateur\]/s);
});

test('an urgent instruction cuts a desktop wait and the next round reads it', { skip, timeout: 60000 }, async (t) => {
  const h = await harness(t, async (index, body, res) => {
    if (index === 1) return sse(res, toolCall('computer', { action: 'wait', seconds: 8 }, 'call_w'), 'tool_calls');
    sse(res, { content: allText(body).includes('change de fenêtre') ? 'Je change de fenêtre.' : 'Sans consigne.' }, 'stop');
  });
  const running = h.turn({ computerControl: true });
  const sessionId = await h.sessionId();
  for (let attempt = 0; attempt < 200; attempt++) {
    const status = await (await fetch(h.base + '/api/automation/status', { headers: h.headers })).json();
    if (status.lastAction === 'computer wait') break;
    await sleep(25);
  }
  const sent = Date.now();
  const answer = await h.steer({ sessionId, text: 'change de fenêtre', urgent: true });
  assert.equal(answer.interrupted, true);
  const result = await running;
  assert.equal(result.response, 'Je change de fenêtre.');
  assert.ok(h.requests[1].at - sent < 2000, `next round ${h.requests[1].at - sent} ms after the instruction (the wait was 8 s)`);
  const toolMessage = h.requests[1].body.messages.find((message) => message.role === 'tool');
  assert.match(String(toolMessage.content), /interrompue par une nouvelle consigne/);
  // The desktop session goes on: interrupting is not stopping.
  const status = await (await fetch(h.base + '/api/automation/status', { headers: h.headers })).json();
  assert.notEqual(status.state, 'stopped');
});

test('an instruction for another user’s session is refused', { skip, timeout: 30000 }, async (t) => {
  const h = await harness(t, async (index, body, res) => sse(res, { content: 'ok' }, 'stop'));
  const answer = await h.steer({ sessionId: 'not-a-session', text: 'x' });
  assert.match(answer.error, /introuvable/i);
});
