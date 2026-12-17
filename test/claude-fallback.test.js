'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldFallback, normalize, pickFallback } = require('../src/accounts/claude-fallback');

const providers = [
  { id: 'claude-code', label: 'Claude', claudeCode: true, configured: true, models: ['claude-opus-5-5'] },
  { id: 'openrouter', label: 'OpenRouter', configured: true, key: { set: true }, models: ['openai/gpt-x'] },
  { id: 'lmstudio', label: 'LM Studio', configured: true, keyless: true, local: true, models: ['local'] },
  { id: 'deepseek', label: 'DeepSeek', configured: false, key: { set: false }, models: ['deepseek-chat'] },
  { id: 'xai-sub', label: 'Grok (abonnement)', configured: true, oauth: 'xai', models: ['grok-4.7', 'grok-4.6'] },
];

test('only a reached limit triggers the switch', () => {
  assert.equal(shouldFallback({ code: 'rate_limited' }), true);
  assert.equal(shouldFallback({ code: 'no_credit' }), true);
  for (const code of ['not_logged_in', 'api_billing', 'aborted', 'cli_failed', 'overloaded']) assert.equal(shouldFallback({ code }), false, code);
  assert.equal(shouldFallback(null), false);
});

test('nothing switches unless it was turned on', () => {
  assert.equal(pickFallback(providers, undefined), null);
  assert.equal(pickFallback(providers, { enabled: false, mode: 'custom', provider: 'openrouter' }), null);
  assert.equal(pickFallback(providers, { enabled: 'true' }), null);
});

test('with no choice made, a subscription comes first, then an API key', () => {
  const auto = pickFallback(providers, { enabled: true });
  assert.deepEqual([auto.id, auto.model, auto.kind, auto.auto], ['xai-sub', 'grok-4.7', 'subscription', true]);
  const apiOnly = pickFallback(providers.filter((entry) => entry.id !== 'xai-sub'), { enabled: true, mode: 'auto' });
  assert.deepEqual([apiOnly.id, apiOnly.kind], ['openrouter', 'api']);
  assert.equal(pickFallback(providers.filter((entry) => ['claude-code', 'lmstudio', 'deepseek'].includes(entry.id)), { enabled: true }), null, 'Claude, local servers and unconfigured providers never qualify');
});

test('a chosen model is used, and a bad choice falls back to automatic', () => {
  const chosen = pickFallback(providers, { enabled: true, mode: 'custom', provider: 'openrouter', model: 'openai/gpt-y' });
  assert.deepEqual([chosen.id, chosen.model, chosen.auto], ['openrouter', 'openai/gpt-y', false]);
  assert.equal(pickFallback(providers, { enabled: true, mode: 'custom', provider: 'openrouter' }).model, 'openai/gpt-x');
  assert.equal(pickFallback(providers, { enabled: true, mode: 'custom', provider: 'claude-code' }).id, 'xai-sub', 'Claude cannot be its own fallback');
  assert.equal(pickFallback(providers, { enabled: true, mode: 'custom', provider: 'deepseek' }).id, 'xai-sub', 'an unconfigured provider is ignored');
  assert.deepEqual(normalize({ enabled: true, mode: 'x', provider: 5 }), { enabled: true, mode: 'auto', provider: '5', model: '' });
});
