'use strict';

// « Arrêter le travail » ends the whole agent turn, not only the computer
// tool: the real server and the real Rust core run against a scripted model
// and a desktop double (an HTTP bridge that records every gesture). Nothing
// here touches the real desktop.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const exe = process.platform === 'win32' ? 'zaalis-agentd.exe' : 'zaalis-agentd';
// The freshly built core, never a stale copy staged in native/dist.
const AGENTD = ['debug', 'release'].map((profile) => path.join(ROOT, 'rust', 'target', profile, exe))
  .filter((file) => fs.existsSync(file)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

function listen(server) { return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))); }
async function readJson(req) { const chunks = []; for await (const chunk of req) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString() || '{}'); }

test('after « Arrêter », no tool runs: the turn, its sub-processes and its waits all stop', { timeout: 90000, skip: !AGENTD && 'zaalis-agentd is not built' }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-stop-test-'));
  const marker = path.join(temp, 'after-stop.txt');
  const quoted = JSON.stringify(marker);
  const requests = [];
  // Round 1: a background process, then a long wait on the desktop, then a
  // command; every later round asks for the same command. None of the
  // commands may run once the user stopped during the wait.
  const provider = http.createServer(async (req, res) => {
    if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: [{ id: 'fixture' }] })); }
    const body = await readJson(req);
    requests.push({ at: Date.now(), body });
    const calls = requests.length === 1
      ? [
        { name: 'process', arguments: JSON.stringify({ action: 'start', command: 'ping -n 120 127.0.0.1', name: 'Tâche du tour' }) },
        { name: 'computer', arguments: JSON.stringify({ action: 'wait', seconds: 8 }) },
        { name: 'run', arguments: JSON.stringify({ command: `echo x > ${quoted}` }) },
      ]
      : [{ name: 'run', arguments: JSON.stringify({ command: `echo x > ${quoted}` }) }];
    res.setHeader('content-type', 'text/event-stream');
    calls.forEach((call, index) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index, id: `call_${requests.length}_${index}`, type: 'function', function: call }] } }] })}\n\n`));
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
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
  const port = 35400 + Math.floor(Math.random() * 500);
  const server = spawn(process.execPath, ['src/app/server.js'], { cwd: ROOT, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, ZAALIS_PORT: String(port), ZAALIS_DATA_DIR: path.join(temp, 'data'), ZAALIS_RUST_CORE: 'on', ZAALIS_AGENTD_PATH: AGENTD,
      ZAALIS_COMPUTER_BRIDGE_URL: `http://127.0.0.1:${bridgePort}`, ZAALIS_COMPUTER_BRIDGE_SECRET: 'test-bridge-secret-0123456789abcdef' } });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let attempt = 0; attempt < 200; attempt++) {
      try { if ((await fetch(base)).ok) break; } catch {}
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const registration = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'stop@zaalis.local', password: 'password123' }) });
    assert.equal(registration.status, 200);
    const headers = { cookie: registration.headers.get('set-cookie').split(';')[0], 'content-type': 'application/json' };
    assert.equal((await fetch(base + '/api/compat/keys', { method: 'PUT', headers, body: JSON.stringify({ keys: { custom: 'sk-fixture-stop-0123456789' }, baseUrls: { custom: `http://127.0.0.1:${providerPort}/v1` } }) })).status, 200);

    const started = Date.now();
    const turn = fetch(base + '/api/agent-chat', { method: 'POST', headers, body: JSON.stringify({ model: 'compat:custom', submodel: 'fixture', permissionMode: 'auto', computerControl: true, message: 'Fais la tâche.' }) })
      .then(async (response) => ({ status: response.status, body: await response.json(), at: Date.now() }));
    // Wait until the desktop wait is under way, then press « Arrêter ».
    let status;
    for (let attempt = 0; attempt < 300; attempt++) {
      status = await (await fetch(base + '/api/automation/status', { headers })).json();
      if (status.lastAction === 'computer wait') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(status.lastAction, 'computer wait', JSON.stringify(status));
    const processesBefore = (await (await fetch(base + '/api/rust-core/processes', { headers })).json()).processes || [];
    assert.ok(processesBefore.some((item) => item.running), 'the turn started its background process');
    const stopAt = Date.now();
    const stopped = await (await fetch(base + '/api/automation/stop', { method: 'POST', headers })).json();
    assert.equal(stopped.state, 'stopped');
    // Without a real stop the scripted model would loop forever: fail, don't hang.
    const outcome = await Promise.race([turn, new Promise((resolve) => setTimeout(() => resolve({ at: Infinity, timedOut: true }), 20000))]);
    assert.ok(!outcome.timedOut, 'the turn did not end after the stop');
    // The 8 s wait was cut short and the turn ended with the stop.
    assert.ok(outcome.at - stopAt < 5000, `turn ended ${outcome.at - stopAt} ms after the stop`);
    assert.ok(outcome.at - started < 8000, 'the desktop wait did not run to its end');
    // Give a runaway loop the time to show itself.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(fs.existsSync(marker), false, 'no command ran after the stop');
    assert.equal(requests.filter((item) => item.at > stopAt).length, 0, 'the model was not called again');
    assert.equal(gestures.filter((item) => item.at > stopAt && !['overlay_stop', 'release_inputs'].includes(item.action)).length, 0, 'no gesture reached the desktop');
    const processesAfter = (await (await fetch(base + '/api/rust-core/processes', { headers })).json()).processes || [];
    assert.equal(processesAfter.filter((item) => item.running).length, 0, 'the background process of the turn was stopped');
    // A later computer call of the stopped session is refused.
    const after = await (await fetch(base + '/api/automation/status', { headers })).json();
    assert.equal(after.state, 'stopped');
  } finally {
    server.kill();
    provider.close();
    bridge.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
  }
});
