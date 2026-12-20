'use strict';
// Stands in for Google's Antigravity CLI (agy), with the output shapes of 1.6.x.
const args = process.argv.slice(2);
const assert = require('node:assert/strict');
const reset = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
if (args.includes('--version')) console.log('1.6.1');
else if (args.includes('login')) console.log('Signed in as someone@example.com (Google OAuth).');
else if (args.includes('models')) console.log('Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-low\tGemini Neon (Low)\ngemini-helium-low\tGemini Helium (Low)\ngemini-pro-orchestrator\tOrchestrator (Carbon)');
else if (args.includes('usage')) {
  assert.ok(args.includes('--json'));
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.2, reset_time: reset },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 0.5, reset_time: reset },
    ] },
    { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', window: '5h', disabled: true, remaining_fraction: 1 }] },
  ] } } }));
}
else {
  const fs = require('node:fs');
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.ok(settings.permissions.deny.includes('command(*)'));
  assert.equal(settings.useG1Credits, false);
  assert.equal(process.env.GEMINI_API_KEY, undefined);
  const model = args[args.indexOf('--model') + 1];
  const message = JSON.parse(fs.readFileSync(0, 'utf8'));
  const emit = event => console.log(JSON.stringify(event));
  assert.equal(message.event, 'user');
  if (model === 'gemini-helium-low' && /limit/.test(message.message.content)) {
    emit({ event: 'result', result: { status: 'ERROR', error: 'RESOURCE_EXHAUSTED: You have hit your weekly limit' } });
    process.exitCode = 1;
  } else if (model === 'gemini-helium-low') {
    for (const text_delta of ['O', 'K']) emit({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta } });
    emit({ event: 'result', result: { status: 'SUCCESS', response: 'OK', usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } });
  } else {
    assert.equal(model, 'gemini-4-neon-high');
    const fragments = ['Réponse ', '<tool_', 'call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>'];
    for (const text_delta of fragments) emit({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta } });
    emit({ event: 'result', result: { status: 'SUCCESS', response: fragments.join(''),
      usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } } });
  }
}
