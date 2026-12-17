'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.ZAALIS_CLAUDE_BIN = FAKE;
const claudeCode = require('../src/accounts/claude-code');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-cc-'));
const body = (message, extra = {}) => ({ model: 'claude-sonnet-5-5', stream: true, messages: [{ role: 'system', content: 'Tu es zaalis.' }, { role: 'user', content: message }], ...extra });
async function drain(request, options) {
  const parts = [];
  for await (const part of claudeCode.streamCompletion(request, options)) parts.push(part);
  return parts;
}
const joined = (parts, key) => parts.map((p) => p.choices[0].delta[key] || '').join('');

test.afterEach(() => { delete process.env.FAKE_AUTH; delete process.env.FAKE_STATE; delete process.env.FAKE_ARGS_FILE; delete process.env.FAKE_PID_FILE; });
test.after(() => claudeCode.killAll());

test('the prompt carries the system text, the tools and the tool results by name', () => {
  const prompt = claudeCode.buildPrompt({
    messages: [
      { role: 'system', content: 'Consigne système' },
      { role: 'user', content: [{ type: 'text', text: 'lis a.txt' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'contenu' },
    ],
    tools: [{ type: 'function', function: { name: 'read', description: 'Lit un fichier', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }, { type: 'function', function: { name: 'bad name!' } }],
  });
  assert.match(prompt, /<instructions_systeme>\nConsigne système/);
  assert.match(prompt, /"name":"read"/);
  assert.doesNotMatch(prompt, /bad name/);
  assert.match(prompt, /<tool_call>\{"name":"read","arguments":\{"path":"a\.txt"\}\}<\/tool_call>/);
  assert.match(prompt, /\[Résultat de l’outil read\]\ncontenu/);
  assert.match(prompt, /image non transmise/);
  assert.doesNotMatch(claudeCode.buildPrompt({ messages: [{ role: 'user', content: 'x' }] }), /protocole_outils/);
});

test('tool calls are recovered whatever way the stream is cut', () => {
  const text = 'Avant <tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call> milieu <tool_call>```json\n{"name":"grep","arguments":{"q":"x"}}\n```</tool_call> fin';
  for (const size of [1, 2, 3, 7, 50, text.length]) {
    const parser = new claudeCode.ToolCallParser();
    let shown = '';
    for (let i = 0; i < text.length; i += size) shown += parser.push(text.slice(i, i + size));
    shown += parser.finish();
    assert.equal(shown, 'Avant  milieu  fin', `chunks of ${size}`);
    assert.deepEqual(parser.calls.map((c) => [c.name, c.arguments]), [['read', '{"path":"a"}'], ['grep', '{"q":"x"}']]);
  }
  const bad = new claudeCode.ToolCallParser();
  assert.equal(bad.push('a <tool_call>pas du json</tool_call> b') + bad.finish(), 'a  b');
  assert.equal(bad.calls.length, 0);
  const open = new claudeCode.ToolCallParser();
  assert.equal(open.push('x <tool_call>{"name":"run","arguments":{}}') + open.finish(), 'x ');
  assert.equal(open.calls[0].name, 'run');
  const plain = new claudeCode.ToolCallParser();
  assert.equal(plain.push('a < b et <tool') + plain.finish(), 'a < b et <tool');
});

test('Claude Code failures become clear messages', () => {
  assert.equal(claudeCode.describeError('Credit balance is too low', 400).code, 'no_credit');
  assert.equal(claudeCode.describeError('Claude usage limit reached', 429).status, 429);
  assert.equal(claudeCode.describeError('Not logged in · Please run /login').code, 'not_logged_in');
  assert.equal(claudeCode.describeError('Overloaded', 529).status, 503);
  assert.equal(claudeCode.describeError('boom').code, 'cli_failed');
  assert.equal(claudeCode.loginUrl('Ouvrez https://claude.ai/oauth/authorize?x=1).'), 'https://claude.ai/oauth/authorize?x=1');
  assert.equal(claudeCode.loginUrl('https://evil.example/claude.ai'), '');
});

test('the program is found through the environment, PATH or the usual folders', () => {
  const dir = tmp();
  const exe = path.join(dir, 'claude.exe');
  fs.writeFileSync(exe, '');
  assert.equal(claudeCode.findBinary({ env: { PATH: dir }, platform: 'win32', home: tmp() }), exe);
  assert.equal(claudeCode.findBinary({ env: { PATH: tmp() }, platform: 'win32', home: tmp() }), '');
  assert.equal(claudeCode.findBinary({ env: { ZAALIS_CLAUDE_BIN: exe } }), exe);
  assert.equal(claudeCode.findBinary({ env: { ZAALIS_CLAUDE_BIN: path.join(dir, 'absent') } }), '');
  const env = claudeCode.cleanEnv({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'u', PATH: 'p' });
  assert.deepEqual(env, { PATH: 'p' });
});

test('the status tells a subscription from API billing and from no sign-in', async () => {
  assert.equal((await claudeCode.status({ force: true })).ready, true);
  process.env.FAKE_AUTH = 'console';
  const api = await claudeCode.status({ force: true });
  assert.equal(api.reason, 'api_billing'); assert.equal(api.ready, false);
  process.env.FAKE_AUTH = 'out';
  const out = await claudeCode.status({ force: true });
  assert.equal(out.reason, 'not_logged_in'); assert.equal(out.loggedIn, false);
  process.env.ZAALIS_CLAUDE_BIN = path.join(tmp(), 'absent.js');
  assert.equal((await claudeCode.status({ force: true })).reason, 'not_installed');
  process.env.ZAALIS_CLAUDE_BIN = FAKE;
  await claudeCode.status({ force: true });
});

test('an answer streams as OpenAI chunks, with the real arguments and no API key', async () => {
  process.env.FAKE_ARGS_FILE = path.join(tmp(), 'args.json');
  process.env.ANTHROPIC_API_KEY = 'must-not-reach-claude';
  await claudeCode.status({ force: true });
  const parts = await drain(body('Dis bonjour'));
  delete process.env.ANTHROPIC_API_KEY;
  assert.equal(parts[0].choices[0].delta.role, 'assistant');
  assert.match(joined(parts, 'content'), /^Bonjour ECHO<</);
  assert.equal(joined(parts, 'reasoning_content'), 'je réfléchis');
  const last = parts[parts.length - 1];
  assert.equal(last.choices[0].finish_reason, 'stop');
  assert.deepEqual(last.usage, { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 });
  const seen = JSON.parse(fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8'));
  assert.ok(seen.args.includes('--tools') && seen.args[seen.args.indexOf('--tools') + 1] === '');
  assert.equal(seen.args[seen.args.indexOf('--model') + 1], 'claude-sonnet-5-5');
  assert.ok(seen.args.includes('--no-session-persistence'));
  assert.equal(seen.env.key, null);
  assert.match(seen.prompt, /Tu es zaalis\./);
});

test('a tool call split across the stream becomes a tool_calls chunk', async () => {
  const parts = await drain(body('CALL-TOOL', { tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }] }));
  assert.equal(joined(parts, 'content'), 'Je lis le fichier.\n');
  const calls = parts.flatMap((p) => p.choices[0].delta.tool_calls || []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].function.name, 'read');
  assert.equal(calls[0].function.arguments, '{"path":"a.txt"}');
  assert.match(calls[0].id, /^call_/);
  assert.equal(parts[parts.length - 1].choices[0].finish_reason, 'tool_calls');
  const whole = await claudeCode.collect(body('CALL-TOOL'));
  assert.equal(whole.choices[0].message.tool_calls[0].function.name, 'read');
  assert.equal(whole.choices[0].finish_reason, 'tool_calls');
});

test('versions that only send the whole message still answer', async () => {
  assert.equal(joined(await drain(body('WHOLE-ONLY')), 'content'), 'Réponse entière');
});

test('errors, sign-out and bad input are reported before or instead of an answer', async () => {
  await assert.rejects(() => drain(body('FAIL-CREDIT')), (error) => error.code === 'no_credit' && error.status === 402);
  await assert.rejects(() => drain(body('FAIL-LIMIT')), (error) => error.code === 'rate_limited');
  await assert.rejects(() => drain({ ...body('x'), model: '--evil' }), (error) => error.code === 'bad_model');
  await assert.rejects(() => drain(body('x'.repeat(3.2 * 1024 * 1024))), (error) => error.code === 'too_long');
  process.env.FAKE_AUTH = 'out';
  await claudeCode.status({ force: true });
  await assert.rejects(() => drain(body('x')), (error) => error.code === 'not_logged_in');
  process.env.FAKE_AUTH = 'console';
  await claudeCode.status({ force: true });
  await assert.rejects(() => drain(body('x')), (error) => error.code === 'api_billing');
});

test('cancelling the request ends the Claude Code process', async () => {
  const pidFile = path.join(tmp(), 'pid');
  process.env.FAKE_PID_FILE = pidFile;
  await claudeCode.status({ force: true });
  const controller = new AbortController();
  const pending = drain(body('SLEEP'), { signal: controller.signal }).catch((error) => error);
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i += 1) await new Promise((r) => setTimeout(r, 50));
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  controller.abort();
  await pending;
  let alive = true;
  for (let i = 0; i < 100 && alive; i += 1) { await new Promise((r) => setTimeout(r, 50)); try { process.kill(pid, 0); } catch { alive = false; } }
  assert.equal(alive, false);
});

test('signing in runs `claude auth login` and reports the outcome', async () => {
  process.env.FAKE_AUTH = 'out';
  process.env.FAKE_STATE = path.join(tmp(), 'state');
  await claudeCode.status({ force: true });
  const flow = claudeCode.startLogin();
  assert.equal(flow.state, 'pending');
  assert.equal(claudeCode.startLogin().id, flow.id, 'one sign-in at a time');
  let now = flow;
  for (let i = 0; i < 100 && now.state === 'pending'; i += 1) { await new Promise((r) => setTimeout(r, 100)); now = claudeCode.loginState(flow.id); }
  assert.equal(now.state, 'connected');
  assert.equal(now.url, 'https://claude.ai/oauth/authorize?code=1');
  assert.equal((await claudeCode.status({ force: true })).ready, true);
  assert.equal(claudeCode.loginState('autre').state, 'none');
});
