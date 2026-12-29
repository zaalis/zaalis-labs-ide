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

test('compact signatures preserve requirements and leave complex schemas verbatim', () => {
  const parameters = {
    type: 'object', additionalProperties: false, required: ['path'],
    properties: { path: { type: 'string' }, limit: { type: 'integer', minimum: 1 }, paths: { type: 'array', items: { type: 'string' } } },
  };
  const complex = { ...parameters, oneOf: [{ required: ['paths'] }, { required: ['path'] }] };
  const tools = [{ name: 'read', description: 'Lire', parameters }, { name: 'mcp', description: 'MCP', parameters: complex }];
  const before = JSON.stringify(tools);
  const prompt = claudeCode.buildPrompt({ tools });
  assert.ok(prompt.includes('"signature":"{path:string,limit?:integer>=1,paths?:string[]}"'));
  assert.ok(prompt.includes(JSON.stringify(tools[1])));
  assert.equal(JSON.stringify(tools), before);
  assert.equal(claudeCode.buildPrompt({ tools }), prompt);
});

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
  assert.equal(claudeCode.describeError('Claude usage limit reached', 429).status, 402);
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
  assert.deepEqual(last.usage, { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12, prompt_tokens_details: { cached_tokens: 2 } });
  const seen = JSON.parse(fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8'));
  assert.ok(seen.args.includes('--tools') && seen.args[seen.args.indexOf('--tools') + 1] === '');
  assert.equal(seen.args[seen.args.indexOf('--model') + 1], 'claude-sonnet-5-5');
  await drain({ ...body('Dis bonjour'), model: 'claude-opus-4-6' });
  const opus = JSON.parse(fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8'));
  assert.equal(opus.args[opus.args.indexOf('--model') + 1], 'claude-opus-4-6[1m]');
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

test('each round is a block, unchanged in the next request, and the marker follows the last one', () => {
  const tools = ['read', 'tool_describe', 'tree'].map((name) => ({ function: { name, parameters: { type: 'object' } } }));
  const call = (id, name, args) => ({ role: 'assistant', content: 'je regarde', tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] });
  const messages = [{ role: 'system', content: 'Consigne' }, { role: 'user', content: 'lis' }];
  const steps = [
    [call('1', 'read', { path: 'a' }), { role: 'tool', tool_call_id: '1', content: 'contenu' }],
    // The described schema enters the conversation: the list must not change.
    [call('2', 'tool_describe', { name: 'tree' }), { role: 'tool', tool_call_id: '2', content: '[T4] {"status":"ok","result":{"name":"tree"}}' }],
    [{ role: 'assistant', content: 'fini' }, { role: 'user', content: 'suite' }],
  ];
  let before = claudeCode.promptParts({ messages, tools: tools.slice(0, 2) });
  for (const step of steps) {
    messages.push(...step);
    const seen = messages.some((m) => m.tool_calls?.[0].function.name === 'tool_describe');
    const after = claudeCode.promptParts({ messages, tools: seen ? tools : tools.slice(0, 2) });
    assert.equal(after.system, before.system);
    assert.deepEqual(after.rounds.slice(0, -1), before.rounds);
    before = after;
  }
  const content = claudeCode.promptContent(before, '1h');
  assert.deepEqual(content.flatMap((part, i) => (part.cache_control ? [i] : [])), [content.length - 2]);
  const sent = content.map((part) => part.text).join('');
  assert.ok(sent.startsWith(before.rounds.join('') + before.tail));
  assert.match(sent, /pas le projet : ignore-le/);
  // A failed description gives no schema: the tool must stay listed.
  const failed = claudeCode.promptParts({ tools, messages: [call('3', 'tool_describe', { name: 'tree' }), { role: 'tool', tool_call_id: '3', content: '{"status":"error"}' }] });
  assert.match(failed.system, /"name":"tree"/);
});

test('one request is one model call, even when the model uses its native tool syntax', async () => {
  process.env.FAKE_ARGS_FILE = path.join(tmp(), 'args.json');
  const parts = await drain(body('NATIVE-TOOL', { tools: [{ function: { name: 'read', parameters: { type: 'object' } } }] }));
  const calls = parts.flatMap((p) => p.choices[0].delta.tool_calls || []);
  assert.deepEqual(calls.map((c) => [c.function.name, c.function.arguments]), [['read', '{"path":"a.txt"}']]);
  assert.equal(parts.at(-1).choices[0].finish_reason, 'tool_calls');
  const { args } = JSON.parse(fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8'));
  assert.equal(args[args.indexOf('--max-turns') + 1], '1');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(!fs.existsSync(args[args.indexOf('--system-prompt-file') + 1]), 'the instructions file is removed');
  const cut = await drain(body('NATIVE-TOOL-CUT'));
  assert.equal(cut.flatMap((p) => p.choices[0].delta.tool_calls || []).length, 0);
  assert.equal(cut.at(-1).choices[0].finish_reason, 'length');
});

test('the cache marker follows the duration Claude Code uses, or is left out', async () => {
  process.env.FAKE_ARGS_FILE = path.join(tmp(), 'args.json');
  const marker = () => JSON.parse(fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8')).content.map((part) => part.cache_control?.ttl).filter(Boolean);
  try {
    for (const [ttl, expected] of [['1h', ['1h']], ['5m', ['5m']], ['1h', ['1h']], ['none', []]]) {
      process.env.FAKE_TTL = ttl;
      const parts = await drain(body('Dis bonjour'));
      assert.equal(parts.filter((p) => p.choices[0].delta.role).length, 1, 'a single opening chunk');
      assert.match(joined(parts, 'content'), /^Bonjour/);
      assert.deepEqual(marker(), expected);
    }
  } finally { delete process.env.FAKE_TTL; }
});

test('versions that only send the whole message still answer', async () => {
  assert.equal(joined(await drain(body('WHOLE-ONLY')), 'content'), 'Réponse entière');
});

test('errors, sign-out and bad input are reported before or instead of an answer', async () => {
  await assert.rejects(() => drain(body('FAIL-CREDIT')), (error) => error.code === 'no_credit' && error.status === 402);
  // The core recognises these words and shortens the conversation.
  await assert.rejects(() => drain(body('FAIL-LONG')), (error) => error.status === 400 && /prompt is too long/.test(error.message));
  await assert.rejects(() => drain(body('FAIL-LIMIT')), (error) => error.code === 'rate_limited');
  await assert.rejects(() => drain({ ...body('x'), model: '--evil' }), (error) => error.code === 'bad_model');
  await assert.rejects(() => drain(body('x'.repeat(16.2 * 1024 * 1024))), (error) => error.code === 'too_long');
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

test('versions are compared number by number', () => {
  assert.equal(claudeCode.compareVersions('2.1.351', '2.1.172'), 1);
  assert.equal(claudeCode.compareVersions('2.1.9', '2.1.10'), -1);
  assert.equal(claudeCode.compareVersions('3.0.0', '3.0.0'), 0);
});

async function finished(read) {
  let now = read();
  for (let i = 0; i < 100 && now.state === 'running'; i += 1) { await new Promise((r) => setTimeout(r, 100)); now = read(); }
  return now;
}

test('an old version is flagged and updated with `claude update`', async () => {
  process.env.FAKE_VERSION_FILE = path.join(tmp(), 'version');
  process.env.ZAALIS_CLAUDE_LATEST = '99.0.0';
  try {
    const before = await claudeCode.status({ force: true });
    assert.equal(before.version, '9.9.9'); assert.equal(before.latest, '99.0.0'); assert.equal(before.updateAvailable, true);
    assert.throws(() => claudeCode.startInstall('install'), (error) => error.code === 'already_installed');
    const job = claudeCode.startInstall('update');
    assert.equal(job.state, 'running');
    assert.equal(claudeCode.startInstall('update').id, job.id, 'one job at a time');
    const now = await finished(() => claudeCode.installState(job.id));
    assert.equal(now.state, 'done');
    const after = await claudeCode.status({ force: true });
    assert.equal(after.version, '99.0.0'); assert.equal(after.updateAvailable, false);
    process.env.FAKE_UPDATE_FAIL = '1';
    const failed = await finished(() => claudeCode.startInstall('update'));
    const end = await finished(() => claudeCode.installState(failed.id));
    assert.equal(end.state, 'error'); assert.match(end.error, /winget install/);
  } finally { delete process.env.FAKE_VERSION_FILE; delete process.env.ZAALIS_CLAUDE_LATEST; delete process.env.FAKE_UPDATE_FAIL; await claudeCode.status({ force: true }); }
});

test('a missing Claude Code is installed with winget, then found', async () => {
  const dir = tmp();
  const target = path.join(dir, 'claude.js');
  const argsFile = path.join(dir, 'winget-args.json');
  process.env.ZAALIS_CLAUDE_BIN = target;
  process.env.ZAALIS_WINGET_BIN = path.join(__dirname, 'fixtures', 'fake-winget.js');
  process.env.FAKE_WINGET_TARGET = target;
  process.env.FAKE_ARGS_FILE = argsFile;
  try {
    const missing = await claudeCode.status({ force: true });
    assert.equal(missing.installed, false); assert.equal(missing.canAutoInstall, true);
    assert.throws(() => claudeCode.startInstall('update'), (error) => error.code === 'not_installed');
    const job = claudeCode.startInstall('install');
    const now = await finished(() => claudeCode.installState(job.id));
    assert.equal(now.state, 'done');
    assert.deepEqual(JSON.parse(fs.readFileSync(argsFile, 'utf8')).slice(0, 3), ['install', '--id', 'Anthropic.ClaudeCode']);
    assert.equal((await claudeCode.status({ force: true })).installed, true);
    fs.unlinkSync(target);
    process.env.FAKE_WINGET_FAIL = '1';
    await claudeCode.status({ force: true });
    const failed = claudeCode.startInstall('install');
    const end = await finished(() => claudeCode.installState(failed.id));
    assert.equal(end.state, 'error'); assert.match(end.error, /Installer failed/);
    delete process.env.ZAALIS_WINGET_BIN;
    process.env.ZAALIS_WINGET_BIN = path.join(dir, 'absent.js');
    assert.throws(() => claudeCode.startInstall('install'), (error) => error.code === 'no_winget');
  } finally {
    process.env.ZAALIS_CLAUDE_BIN = FAKE;
    for (const key of ['ZAALIS_WINGET_BIN', 'FAKE_WINGET_TARGET', 'FAKE_ARGS_FILE', 'FAKE_WINGET_FAIL']) delete process.env[key];
    await claudeCode.status({ force: true });
  }
});

test('the code is read only from Anthropic’s callback address', () => {
  const good = 'https://platform.claude.com/oauth/code/callback?code=abcdefgh12345&state=zyxwvuts98765';
  assert.equal(claudeCode.codeFromUrl(good), 'abcdefgh12345#zyxwvuts98765');
  assert.equal(claudeCode.codeFromUrl('https://evil.example/oauth/code/callback?code=abcdefgh12345&state=zyxwvuts98765'), '');
  assert.equal(claudeCode.codeFromUrl('http://platform.claude.com/oauth/code/callback?code=abcdefgh12345&state=zyxwvuts98765'), '');
  assert.equal(claudeCode.codeFromUrl('https://platform.claude.com/other?code=abcdefgh12345&state=zyxwvuts98765'), '');
  assert.equal(claudeCode.codeFromUrl('https://platform.claude.com/oauth/code/callback?code=a b&state=x'), '');
  assert.equal(claudeCode.codeFromUrl('pas une url'), '');
});

async function loginOutcome(options, mutate) {
  process.env.FAKE_AUTH = 'out';
  process.env.FAKE_STATE = path.join(tmp(), 'state');
  process.env.FAKE_LOGIN_CODE = 'abcdefgh12345#zyxwvuts98765';
  process.env.FAKE_ARGS_FILE = path.join(tmp(), 'login.json');
  await claudeCode.status({ force: true });
  const flow = claudeCode.startLogin(options);
  if (mutate) await mutate(flow);
  let now = flow;
  for (let i = 0; i < 80 && now.state === 'pending'; i += 1) { await new Promise((r) => setTimeout(r, 100)); now = claudeCode.loginState(flow.id); }
  return now;
}

test('with the IDE browser, the page opens there and the code is picked up by itself', async () => {
  const opened = [];
  let tabs = '';
  const now = await loginOutcome(
    { browser: 'ide', openUrl: async (url) => { opened.push(url); setTimeout(() => { tabs = 'abcdefgh12345#zyxwvuts98765'; }, 200); return 'ide'; }, findCode: () => tabs },
    async (flow) => { assert.equal(flow.browser, 'ide'); });
  try {
    assert.equal(now.state, 'connected');
    assert.equal(opened.length, 1);
    assert.match(opened[0], /^https:\/\/claude\.com\/cai\/oauth\/authorize/);
    assert.equal(now.opened, 'ide');
    const seen = JSON.parse(fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8'));
    assert.ok(seen.browser && /help\.exe$|true$/.test(seen.browser), 'Claude Code must not open the Windows browser itself');
  } finally { await claudeCode.status({ force: true }); }
});

test('a code pasted by hand finishes the sign-in, a wrong one is refused', async () => {
  const now = await loginOutcome({ browser: 'ide', openUrl: async () => 'system' }, async (flow) => {
    await new Promise((r) => setTimeout(r, 400));
    assert.throws(() => claudeCode.submitLoginCode(flow.id, 'trop court'), (error) => error.code === 'bad_code');
    assert.throws(() => claudeCode.submitLoginCode('autre', 'abcdefgh12345#zyxwvuts98765'), (error) => error.code === 'no_login');
    claudeCode.submitLoginCode(flow.id, 'abcdefgh12345#zyxwvuts98765');
  });
  assert.equal(now.state, 'connected');
  assert.equal(now.opened, 'system');
  const wrong = await loginOutcome({ browser: 'system' }, async (flow) => {
    await new Promise((r) => setTimeout(r, 400));
    claudeCode.submitLoginCode(flow.id, 'zzzzzzzz1111#yyyyyyyy2222');
  });
  assert.equal(wrong.state, 'error');
  assert.equal(JSON.parse(fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8')).browser, null, 'the system mode leaves Claude Code its own browser');
  await claudeCode.status({ force: true });
});

test('the billing really used is confirmed by each request, and an API key is refused', async () => {
  await claudeCode.status({ force: true });
  assert.equal((await claudeCode.status({ force: true })).billing, 'subscription');
  await drain(body('Dis bonjour'));
  assert.equal(claudeCode.lastBilling().billing, 'subscription');
  process.env.FAKE_KEY_SOURCE = 'ANTHROPIC_API_KEY';
  try {
    await assert.rejects(() => drain(body('Dis bonjour')), (error) => error.code === 'api_billing' && error.status === 402);
    assert.equal(claudeCode.lastBilling().billing, 'api');
  } finally { delete process.env.FAKE_KEY_SOURCE; }
  process.env.FAKE_AUTH = 'console';
  assert.equal((await claudeCode.status({ force: true })).billing, 'api');
  delete process.env.FAKE_AUTH;
  await claudeCode.status({ force: true });
});

test('the quota reported by Claude Code is kept, saved and reloaded', async () => {
  const file = path.join(tmp(), 'claude-state.json');
  claudeCode.configure({ file });
  process.env.FAKE_QUOTA = '0.85'; process.env.FAKE_QUOTA_STATUS = 'allowed_warning';
  try {
    await claudeCode.status({ force: true });
    await drain(body('Dis bonjour'));
    const [limit] = claudeCode.quotaSnapshot();
    assert.equal(limit.type, 'five_hour'); assert.equal(limit.utilization, 0.85); assert.equal(limit.status, 'allowed_warning'); assert.equal(limit.resetsAt, 1900000000);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).quota.five_hour.utilization, 0.85);
    claudeCode.configure({ file }); // a restart reads it back
    assert.equal(claudeCode.quotaSnapshot()[0].utilization, 0.85);
  } finally { delete process.env.FAKE_QUOTA; delete process.env.FAKE_QUOTA_STATUS; claudeCode.configure({ file: '' }); }
});

test('the diagnostic walks through every check and stops where it fails', async () => {
  process.env.FAKE_QUOTA = '0.9'; process.env.FAKE_QUOTA_STATUS = 'allowed_warning';
  try {
    const good = await claudeCode.diagnose();
    assert.deepEqual(good.steps.map((s) => s.id), ['program', 'version', 'login', 'request', 'billing', 'quota']);
    assert.equal(good.steps.find((s) => s.id === 'request').state, 'ok');
    assert.equal(good.steps.find((s) => s.id === 'billing').state, 'ok');
    assert.equal(good.steps.find((s) => s.id === 'quota').state, 'warn');
    assert.equal(good.ok, true);
    process.env.FAKE_KEY_SOURCE = 'ANTHROPIC_API_KEY';
    const api = await claudeCode.diagnose();
    assert.equal(api.ok, false); assert.equal(api.steps.find((s) => s.id === 'billing').state, 'fail');
    delete process.env.FAKE_KEY_SOURCE;
    process.env.FAKE_AUTH = 'out';
    const out = await claudeCode.diagnose();
    assert.equal(out.ok, false); assert.equal(out.steps[out.steps.length - 1].id, 'login');
    process.env.ZAALIS_CLAUDE_BIN = path.join(tmp(), 'absent.js');
    const none = await claudeCode.diagnose();
    assert.deepEqual(none.steps.map((s) => [s.id, s.state]), [['program', 'fail']]);
  } finally {
    for (const key of ['FAKE_QUOTA', 'FAKE_QUOTA_STATUS', 'FAKE_KEY_SOURCE', 'FAKE_AUTH']) delete process.env[key];
    process.env.ZAALIS_CLAUDE_BIN = FAKE;
    await claudeCode.status({ force: true });
  }
});
