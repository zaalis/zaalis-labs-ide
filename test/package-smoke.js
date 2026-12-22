'use strict';

// Run after build:server. Exercises the actual packaged Windows server with
// disposable account data, leaving the user's installed account untouched.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const exe = path.resolve(__dirname, '..', 'native', 'dist', 'zaalis-server.exe');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-package-smoke-'));
const base = 'http://127.0.0.1:31958';
const verifyAgy = process.env.ZAALIS_VERIFY_AGY_INSTALL === '1';
const agyProfile = path.join(dataDir, 'agy-profile');
if (verifyAgy) fs.mkdirSync(agyProfile);
const child = spawn(exe, [], {
  cwd: path.dirname(exe),
  env: { ...process.env, ZAALIS_PORT: '31958', ZAALIS_DATA_DIR: dataDir, ZAALIS_RUST_CORE: 'off',
    ...(verifyAgy ? { LOCALAPPDATA: agyProfile, TEMP: agyProfile, TMP: agyProfile, ZAALIS_AGY_BIN: '' } : {}) },
  stdio: 'ignore', windowsHide: true,
});

async function main() {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`packaged server exited: ${child.exitCode}`);
    try { if ((await fetch(base)).ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const home = await fetch(base);
  assert.equal(home.status, 200);
  const page = await home.text();
  assert.match(page, /gguf-install-shortcut/);
  assert.match(page, /chatgpt-sub-connect/);
  assert.match(page, /remote-qr-stage/);
  const historyScript = await (await fetch(base + '/script/ai-history.js')).text();
  assert.match(historyScript, /'live-agent-body'/);
  const navScript = await (await fetch(base + '/script/workspace.js')).text();
  assert.match(navScript, /createConversationMenu/);
  const register = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'package-smoke@zaalis.local', password: 'password123' }),
  });
  assert.equal(register.status, 200);
  const cookie = register.headers.get('set-cookie');
  const headers = { cookie, 'content-type': 'application/json' };
  assert.match(page, /subscription-stack[\s\S]+id="antigravity-subscription"/);
  assert.equal((await fetch(base + '/script/antigravity.js', { headers })).status, 200);
  assert.equal((await fetch(base + '/api/antigravity/status', { headers })).status, 403);
  assert.equal((await fetch(base + '/api/preferences', { method: 'PUT', headers,
    body: JSON.stringify({ updateChannel: 'beta' }) })).status, 200);
  const getAgy = async () => {
    const response = await fetch(base + '/api/antigravity/status', { headers, signal: AbortSignal.timeout(70000) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const before = await getAgy();
  assert.equal(before.providers.find(p => p.id === 'antigravity').antigravity.canAutoInstall, true);
  if (verifyAgy) {
    assert.equal(before.providers.find(p => p.id === 'antigravity').antigravity.installed, false);
    const started = await fetch(base + '/api/antigravity/action', {
      method: 'POST', headers, body: JSON.stringify({ action: 'install' }), signal: AbortSignal.timeout(10000),
    });
    assert.equal(started.status, 202);
    assert.equal((await started.json()).job.state, 'running');
    let result;
    for (let attempt = 0; attempt < 160; attempt++) {
      result = await getAgy();
      if (result.job?.state !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    assert.equal(result.job?.state, 'done', JSON.stringify(result.job));
    const status = result.providers.find(p => p.id === 'antigravity').antigravity;
    assert.equal(status.installed, true);
    assert.match(status.version, /^\d+\.\d+\.\d+$/);
    assert.ok(fs.existsSync(path.join(agyProfile, 'agy', 'bin', 'agy.exe')));
    console.log(`Packaged server installed official Antigravity CLI ${status.version} into the test profile.`);
  }
  assert.equal((await fetch(base + '/api/preferences', { method: 'PUT', headers,
    body: JSON.stringify({ updateChannel: 'stable' }) })).status, 200);
  // Verify that the new modules are included in the actual packaged binary.
  for (const asset of ['interaction-polish.css', 'script/action-menu.js', 'design-system.css', 'script/ui-foundation.js', 'script/settings-layout.js', 'script/settings-persistence.js', 'script/model-picker.js', 'script/command-palette.js', 'script/project-actions.js', 'script/shell-layout.js', 'script/inline-approval.js', 'script/ui-accessibility.js', 'collaboration.css', 'script/markdown-tables.js', 'script/conversation-actions.js', 'script/task-center.js', 'script/clarification.js', 'catalog.js', 'ant-icons.css', 'script/ant-icons.js']) {
    assert.equal((await fetch(`${base}/${asset}`)).status, 200, asset);
  }
  const canonical = await (await fetch(`${base}/api/conversations`, { method: 'POST', headers,
    body: JSON.stringify({ title: 'Packaged canonical chat', projectPath: dataDir }) })).json();
  assert.ok(canonical.conversation?.id);
  const fork = await (await fetch(`${base}/api/conversations/${canonical.conversation.id}/fork`, { method: 'POST', headers, body: '{}' })).json();
  assert.notEqual(fork.conversation.id, canonical.conversation.id);
  assert.equal(fork.conversation.parentId, canonical.conversation.id);
  const knowledge = await (await fetch(`${base}/api/knowledge`, { method: 'POST', headers,
    body: JSON.stringify({ title: 'Package fixture', content: 'Knowledge modules are packaged.', root: dataDir }) })).json();
  assert.ok(knowledge.record?.id);
  const task = await (await fetch(`${base}/api/tasks`, { method: 'POST', headers,
    body: JSON.stringify({ title: 'Package task', prompt: 'Read the project.', root: dataDir, enabled: false }) })).json();
  assert.equal(task.task?.enabled, false);
  const terminalResponse = await fetch(`${base}/api/terminal/sessions`, { method: 'POST', headers, body: JSON.stringify({ cwd: dataDir }) });
  assert.equal(terminalResponse.status, 200);
  const terminal = await terminalResponse.json();
  await fetch(`${base}/api/terminal/sessions/${terminal.id}/input`, { method: 'POST', headers,
    body: JSON.stringify({ data: 'echo ZAALIS_PACKAGE_PTY_OK\r' }) });
  let terminalOutput = '';
  for (let attempt = 0; attempt < 80; attempt++) {
    terminalOutput = (await (await fetch(`${base}/api/terminal/sessions/${terminal.id}`, { headers })).json()).output || '';
    if (terminalOutput.includes('ZAALIS_PACKAGE_PTY_OK')) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.match(terminalOutput, /ZAALIS_PACKAGE_PTY_OK/);
  assert.equal((await fetch(`${base}/api/terminal/sessions/${terminal.id}`, { method: 'DELETE', headers })).status, 200);
  const caps = await (await fetch(`${base}/api/model-capabilities?provider=codex&model=gpt-5.6-sol`, { headers })).json();
  assert.equal(caps.reasoning.supported, true);
  assert.equal(caps.reasoning.levels.length, 5);
  const gguf = await (await fetch(`${base}/api/gguf-models`, { headers })).json();
  assert.deepEqual(gguf.models, []);
  const pref = await fetch(`${base}/api/preferences`, { method: 'PUT', headers,
    body: JSON.stringify({ permissionMode: 'auto' }) });
  assert.equal(pref.status, 200);
  assert.equal((await (await fetch(`${base}/api/preferences`, { headers })).json()).permissionMode, 'auto');
  assert.deepEqual(await (await fetch(`${base}/api/chatgpt/status`, { headers })).json(), { connected: false });
  const providers = (await (await fetch(`${base}/api/compat/providers`, { headers })).json()).providers;
  assert.equal(providers.find((provider) => provider.id === 'chatgpt').oauth, 'chatgpt');
  // Personal MCP servers (stdio transport) and the built-in Blender connection
  // are in the packaged server; the entries of the former Blender preset are
  // dropped, and nothing is installed into Blender without consent.
  assert.equal((await fetch(base + '/image/blender.png')).status, 200);
  assert.ok(fs.statSync(path.join(path.dirname(exe), 'blender', 'zaalis-bridge-1.0.1.zip')).size > 0);
  const legacy = await (await fetch(`${base}/api/mcp`, { method: 'PUT', headers,
    body: JSON.stringify({ servers: [{ id: 'blender', name: 'Blender MCP', endpoint: 'http://127.0.0.1:9876/mcp' }, { id: 'notes', name: 'Notes', command: 'npx', args: ['-y', 'x'] }] }) })).json();
  assert.deepEqual(legacy.servers.map((server) => [server.id, server.transport]), [['notes', 'stdio']]);
  const blenderStatus = await (await fetch(`${base}/api/blender/status`, { headers })).json();
  assert.equal(blenderStatus.id, 'blender');
  assert.ok(['missing', 'unsupported', 'install', 'ready'].includes(blenderStatus.state));
  const refused = await fetch(`${base}/api/blender/install`, { method: 'POST', headers, body: '{}' });
  assert.equal(refused.status, 400);
  assert.equal((await fetch(`${base}/api/internal/blender-mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' }, body: '{}' })).status, 401);
  const missing = await (await fetch(`${base}/api/mcp/test`, { method: 'POST', headers,
    body: JSON.stringify({ server: { name: 'missing', command: 'zaalis-no-such-program' } }) })).json();
  assert.equal(missing.ok, false);
  assert.match(missing.error, /introuvable/);
  // Dictation: the local engine is shipped beside the server, the endpoint
  // exists, and silence costs no transcription. (/api/voice-status is left
  // alone here: it would start the one-time download of the speech model.)
  const dictation = await (await fetch(base + '/script/ai-voice.js')).text();
  assert.match(dictation, /\/api\/stt/);
  assert.ok(fs.statSync(path.join(path.dirname(exe), 'whisper', 'whisper-cli.exe')).size > 0);
  const silence = Buffer.alloc(44 + 16000 * 2);
  silence.write('RIFF', 0, 'ascii'); silence.writeUInt32LE(36 + 32000, 4); silence.write('WAVEfmt ', 8, 'ascii');
  silence.writeUInt32LE(16, 16); silence.writeUInt16LE(1, 20); silence.writeUInt16LE(1, 22); silence.writeUInt32LE(16000, 24);
  silence.writeUInt32LE(32000, 28); silence.writeUInt16LE(2, 32); silence.writeUInt16LE(16, 34);
  silence.write('data', 36, 'ascii'); silence.writeUInt32LE(32000, 40);
  const heard = await (await fetch(`${base}/api/stt`, { method: 'POST', headers,
    body: JSON.stringify({ audio: silence.toString('base64'), language: 'fr' }) })).json();
  assert.deepEqual(heard, { text: '', engine: 'none', silent: true });
  process.stdout.write('Packaged Windows server: canonical conversations, knowledge, tasks, real PTY, static UI, reasoning, GGUF, preferences, ChatGPT sign-in, MCP stdio, Blender, dictation OK\n');
}

main().catch(error => { process.stderr.write(`${error.stack || error}\n`); process.exitCode = 1; })
  .finally(async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise(resolve => child.once('exit', resolve));
    }
    const tempRoot = fs.realpathSync(os.tmpdir()) + path.sep;
    if (!fs.realpathSync(dataDir).startsWith(tempRoot) || path.basename(dataDir).indexOf('zaalis-package-smoke-') !== 0) {
      throw new Error(`Unexpected cleanup target: ${dataDir}`);
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
