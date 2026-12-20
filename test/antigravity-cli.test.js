'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const agy = require('../src/accounts/antigravity-cli');
const { pickFallback, candidates } = require('../src/accounts/claude-fallback');

process.env.ZAALIS_AGY_BIN = path.join(__dirname, 'fixtures', 'fake-agy.js');
process.env.GEMINI_API_KEY = 'test-key-not-for-cli';

test('the model list of agy 1.6 (tab-separated) is read', () => {
  const rows = agy.parseModels('Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\nold-style-model    Old Style');
  assert.deepEqual(rows.map(row => row.slug), ['gemini-4-neon-high', 'claude-opus-5-5-low', 'old-style-model']);
  assert.equal(rows[1].displayName, 'Claude Opus 5.5 (Low)');
  assert.deepEqual(agy.parseQuota('not json'), []);
});

test('Antigravity exposes account, live models, quota bars and streamed Zaalis tool calls', async () => {
  const state = await agy.status({ force: true });
  assert.equal(state.ready, true);
  assert.equal(state.account, 'someone@example.com');
  // One entry per model; the reasoning levels are chosen apart, like Claude.
  assert.deepEqual(state.models.map(row => [row.slug, row.displayName, row.efforts]), [
    ['gemini-4-neon', 'Gemini Neon', ['low', 'high']],
    ['gemini-helium', 'Gemini Helium', ['low']],
    ['gemini-pro-orchestrator', 'Orchestrator (Carbon)', []],
  ]);
  const weekly = state.quota.find(item => item.group === 'Gemini Models' && item.window === 'weekly');
  assert.ok(Math.abs(weekly.utilization - 0.8) < 1e-9);
  assert.ok(weekly.resetsAt > Date.now() / 1000);
  assert.equal(state.quota.find(item => item.disabled).utilization, null);
  assert.equal(agy.publicStatus().bin, undefined);
  const body = { model: 'gemini-4-neon', reasoning_effort: 'high', messages: [{ role: 'user', content: 'Lis le fichier a.txt.' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }] };
  const result = await agy.collect(body);
  assert.equal(result.choices[0].message.content, 'Réponse ');
  assert.equal(result.choices[0].finish_reason, 'tool_calls');
  assert.equal(result.choices[0].message.tool_calls[0].function.arguments, '{"path":"a.txt"}');
  assert.equal(result.usage.total_tokens, 13);
  await assert.rejects(agy.collect({ ...body, model: 'unknown-model' }), { status: 400 });
});

test('a model and a reasoning level resolve to the real agy slug', () => {
  const models = agy.groupModels(agy.parseModels('gemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-xhigh\tGemini Neon (XHigh)\ngemini-4-neon-low\tGemini Neon (Low)\ngemini-4-neon-medium\tGemini Neon (Medium)\ngemini-pro-orchestrator\tOrchestrator (Carbon)'));
  assert.deepEqual(models[0].efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(agy.resolveModel(models, 'gemini-4-neon', 'xhigh'), 'gemini-4-neon-xhigh');
  assert.equal(agy.resolveModel(models, 'gemini-4-neon', ''), 'gemini-4-neon-high', 'default level is High');
  assert.equal(agy.resolveModel(models, 'gemini-4-neon', 'max'), 'gemini-4-neon-high', 'an unknown level falls back to the default');
  assert.equal(agy.resolveModel(models, 'gemini-4-neon-low', ''), 'gemini-4-neon-low', 'an older saved slug still works');
  assert.equal(agy.resolveModel(models, 'gemini-pro-orchestrator', 'high'), 'gemini-pro-orchestrator');
  assert.equal(agy.resolveModel(models, 'nope', 'high'), '');
});

test('a reached Gemini limit is reported so the fallback can take over', async () => {
  await assert.rejects(agy.collect({ model: 'gemini-helium', messages: [{ role: 'user', content: 'limit' }] }),
    { status: 429, code: 'rate_limited' });
});

test('the diagnostic runs the same checks as Claude, with one real request', async () => {
  const report = await agy.diagnose();
  assert.deepEqual(report.steps.map(step => [step.id, step.state]),
    [['program', 'ok'], ['version', 'ok'], ['login', 'ok'], ['models', 'ok'], ['request', 'ok'], ['quota', 'warn']]);
  assert.equal(report.steps.find(step => step.id === 'request').model, 'gemini-helium');
  assert.equal(report.ok, true);
});

test('Gemini never falls back to itself, but can fall back to Claude', () => {
  const providers = [
    { id: 'claude-code', label: 'Claude', claudeCode: true, subscription: true, configured: true, models: ['claude-opus-5-5'] },
    { id: 'antigravity', label: 'Gemini', antigravity: true, subscription: true, configured: true, models: ['gemini-4-neon-high'] },
  ];
  assert.deepEqual(candidates(providers, 'antigravity').map(item => item.id), ['claude-code']);
  assert.equal(pickFallback(providers, { enabled: true }, 'antigravity').id, 'claude-code');
  assert.equal(pickFallback(providers, { enabled: true }).id, 'antigravity');
});
