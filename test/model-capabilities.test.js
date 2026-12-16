'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { modelCapabilities, bindingCapabilities } = require('../src/accounts/model-capabilities');

test('Mistral exposes native thinking without a misleading effort selector', () => {
  const caps = modelCapabilities('mistral', 'mistral-small-latest', { ready: true });
  assert.equal(caps.reasoning.mode, 'native');
  assert.equal(caps.reasoning.supported, false);
  assert.deepEqual(caps.reasoning.levels, []);
  assert.equal(bindingCapabilities(caps).reasoning, 'native');
});

test('local capabilities come from runtime metadata, not a model filename', () => {
  const unknown = modelCapabilities('local', 'custom:latest', { ready: false });
  assert.equal(unknown.tools, false);
  assert.equal(unknown.vision, false);
  assert.equal(unknown.ready, false);
  const confirmed = modelCapabilities('local', 'custom:latest', {
    ready: true, localCapabilities: ['tools', 'vision', 'thinking'], contextWindow: 8192,
  });
  assert.equal(confirmed.tools, true);
  assert.equal(confirmed.vision, true);
  assert.equal(confirmed.reasoning.mode, 'native');
  assert.equal(bindingCapabilities(confirmed).max_context, 8192);
});

test('GGUF keeps text tools and exposes the llama.cpp effort request', () => {
  const caps = modelCapabilities('gguf', 'SmolLM2-135M-Instruct-Q4_K_M.gguf', { ready: true, contextWindow: 4096 });
  assert.equal(caps.tools, false);
  assert.equal(bindingCapabilities(caps).native_tools, false);
  assert.equal(caps.vision, false);
  assert.equal(caps.reasoning.supported, true);
  assert.equal(caps.reasoning.levels.length, 8);
});

test('GGUF switches to native tools only when the engine reports support', () => {
  const caps = modelCapabilities('gguf', 'Qwen3.5-9B-Q4_K_M.gguf', { ready: true, contextWindow: 16384, localCapabilities: ['tools'] });
  assert.equal(caps.tools, true);
  assert.equal(bindingCapabilities(caps).native_tools, true);
  assert.equal(caps.vision, false, 'tools support says nothing about vision');
});

test('cloud providers keep native tools whatever the GGUF facts say', () => {
  for (const [provider, model] of [['codex', 'gpt-5'], ['claude', 'claude-opus-5-5'], ['mistral', 'mistral-small-latest'], ['gemini', 'gemini-3-pro'], ['grok', 'grok-4'], ['kimi', 'kimi-k2']]) {
    const caps = modelCapabilities(provider, model, { ready: true, localCapabilities: [] });
    assert.equal(bindingCapabilities(caps).native_tools, true, provider);
  }
});
