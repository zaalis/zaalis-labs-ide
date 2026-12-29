'use strict';
// Stand-in for the `claude` program, used by the Claude subscription tests.
// FAKE_AUTH = ready | console | out (default ready), FAKE_STATE = file that
// `auth login` writes so a later `auth status` reports a signed-in account.
const fs = require('fs');
const args = process.argv.slice(2);
const state = process.env.FAKE_STATE;
const mode = () => (state && fs.existsSync(state) ? 'ready' : process.env.FAKE_AUTH || 'ready');
const say = (value) => process.stdout.write(JSON.stringify(value) + '\n');

const versionFile = process.env.FAKE_VERSION_FILE;
const version = () => (versionFile && fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8').trim() : '9.9.9');
if (args[0] === '--version') { console.log(version() + ' (Claude Code)'); process.exit(0); }
if (args[0] === 'update') { if (versionFile) fs.writeFileSync(versionFile, '99.0.0'); console.log('Updated'); process.exit(process.env.FAKE_UPDATE_FAIL ? 1 : 0); }
if (args[0] === 'auth' && args[1] === 'status') {
  const m = mode();
  say(m === 'out' ? { loggedIn: false } : { loggedIn: true, authMethod: m === 'console' ? 'console' : 'claude.ai', subscriptionType: 'max' });
  process.exit(m === 'out' ? 1 : 0);
}
if (args[0] === 'auth' && args[1] === 'login' && process.env.FAKE_LOGIN_CODE) {
  // Manual flow: the page's code must be pasted on stdin.
  if (process.env.FAKE_ARGS_FILE) fs.writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify({ browser: process.env.BROWSER || null }));
  console.log('Opening browser to sign in…\nIf the browser didn\'t open, visit: https://claude.com/cai/oauth/authorize?code=true&state=s1\nPaste code here if prompted > ');
  let typed = '';
  process.stdin.on('data', (d) => {
    typed += d;
    if (!typed.includes('\n')) return;
    if (typed.trim() === process.env.FAKE_LOGIN_CODE) { if (state) fs.writeFileSync(state, 'ok'); process.exit(0); }
    process.exit(1);
  });
  return;
}
if (args[0] === 'auth' && args[1] === 'login') {
  console.log('Ouvrez https://claude.ai/oauth/authorize?code=1 pour vous connecter');
  setTimeout(() => { if (state) fs.writeFileSync(state, 'ok'); process.exit(0); }, 250);
  return;
}
if (args.includes('-p')) {
  let raw = '';
  process.stdin.on('data', (d) => { raw += d; });
  process.stdin.on('end', () => {
    const systemFile = args[args.indexOf('--system-prompt-file') + 1];
    const system = args.includes('--system-prompt-file') ? fs.readFileSync(systemFile, 'utf8') : '';
    const content = args.includes('--input-format') ? JSON.parse(raw).message?.content || [] : [{ type: 'text', text: raw }];
    const prompt = system + '\n\n' + content.map((part) => part.text).join('');
    const seen = { args, env: { key: process.env.ANTHROPIC_API_KEY || null }, prompt, system, content };
    if (process.env.FAKE_ARGS_FILE) fs.writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(seen));
    if (process.env.FAKE_TTL) {
      const ttl = content.map((part) => part.cache_control?.ttl).find(Boolean);
      if (ttl && ttl !== process.env.FAKE_TTL) return say({ type: 'result', subtype: 'success', is_error: true, api_error_status: 400, result: "API Error: 400 messages.1.content.0.cache_control.ttl: a ttl='1h' cache_control block must not come after a ttl='5m' cache_control block." });
    }
    if (process.env.FAKE_PID_FILE) fs.writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
    say({ type: 'system', subtype: 'init', tools: [], apiKeySource: process.env.FAKE_KEY_SOURCE || 'none' });
    const delta = (text) => say({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
    say({ type: 'rate_limit_event', rate_limit_info: { status: process.env.FAKE_QUOTA_STATUS || 'allowed', resetsAt: 1900000000, rateLimitType: 'five_hour', utilization: Number(process.env.FAKE_QUOTA || 0.42), isUsingOverage: false } });
    const done = (text, extra = {}) => say({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2 }, ...extra });
    if (prompt.includes('FAIL-CREDIT')) return say({ type: 'result', subtype: 'success', is_error: true, api_error_status: 400, result: 'Credit balance is too low' });
    if (prompt.includes('FAIL-LIMIT')) return say({ type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: 'Claude usage limit reached' });
    if (prompt.includes('FAIL-LONG')) return say({ type: 'result', subtype: 'success', is_error: true, api_error_status: 400, result: 'Prompt is too long' });
    if (prompt.includes('NATIVE-TOOL')) {
      const cut = prompt.includes('NATIVE-TOOL-CUT');
      say({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read', input: {} } } });
      for (const partial_json of ['{"path":', ...(cut ? [] : ['"a.txt"}'])]) say({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json } } });
      return say({ type: 'result', subtype: 'error_max_turns', is_error: true, stop_reason: cut ? 'max_tokens' : 'tool_use', errors: ['Reached maximum number of turns (1)'], usage: { input_tokens: 7, output_tokens: 3 } });
    }
    if (prompt.includes('SLEEP')) { setInterval(() => {}, 1000); return; }
    if (prompt.includes('WHOLE-ONLY')) { say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Réponse entière' }] } }); return done('Réponse entière'); }
    if (prompt.includes('CALL-TOOL') && prompt.includes('[Résultat de l’outil')) {
      const seen = prompt.slice(prompt.lastIndexOf('[Résultat de l’outil')).replace(/\s+/g, ' ').slice(0, 160);
      delta('FINAL<<' + seen + '>>');
      return done('fin');
    }
    if (prompt.includes('CALL-TOOL')) {
      for (const part of ['Je lis ', 'le fichier.\n<tool', '_call>{"name":"re', 'ad","arguments":{"path":"a.txt"}}</tool_', 'call>']) delta(part);
      return done('Je lis le fichier.');
    }
    for (const part of ['Bon', 'jour ', 'ECHO<<' + prompt.slice(-60).replace(/\s+/g, ' ') + '>>']) delta(part);
    say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'je réfléchis' } } });
    done('Bonjour');
  });
  return;
}
console.error('unknown invocation', args.join(' '));
process.exit(2);
