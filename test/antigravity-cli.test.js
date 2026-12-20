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
  assert.deepEqual(state.models.map(row => row.displayName), ['Gemini Neon (High)', 'Gemini Helium (Low)']);
  const weekly = state.quota.find(item => item.group === 'Gemini Models' && item.window === 'weekly');
  assert.ok(Math.abs(weekly.utilization - 0.8) < 1e-9);
  assert.ok(weekly.resetsAt > Date.now() / 1000);
  assert.equal(state.quota.find(item => item.disabled).utilization, null);
  assert.equal(agy.publicStatus().bin, undefined);
  const body = { model: 'gemini-4-neon-high', messages: [{ role: 'user', content: 'Lis le fichier a.txt.' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }] };
  const result = await agy.collect(body);
  assert.equal(result.choices[0].message.content, 'Réponse ');
  assert.equal(result.choices[0].finish_reason, 'tool_calls');
  assert.equal(result.choices[0].message.tool_calls[0].function.arguments, '{"path":"a.txt"}');
  assert.equal(result.usage.total_tokens, 13);
  await assert.rejects(agy.collect({ ...body, model: 'unknown-model' }), { status: 400 });
});

test('a reached Gemini limit is reported so the fallback can take over', async () => {
  await assert.rejects(agy.collect({ model: 'gemini-helium-low', messages: [{ role: 'user', content: 'limit' }] }),
    { status: 429, code: 'rate_limited' });
});

test('the diagnostic runs the same checks as Claude, with one real request', async () => {
  const report = await agy.diagnose();
  assert.deepEqual(report.steps.map(step => [step.id, step.state]),
    [['program', 'ok'], ['version', 'ok'], ['login', 'ok'], ['models', 'ok'], ['request', 'ok'], ['quota', 'warn']]);
  assert.equal(report.steps.find(step => step.id === 'request').model, 'gemini-helium-low');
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
