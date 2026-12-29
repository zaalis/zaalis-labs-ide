'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { modelCapabilities, bindingCapabilities } = require('../src/accounts/model-capabilities');
const catalog = require('../src/accounts/model-catalog');
const compat = require('../src/accounts/compat-providers');

test('Claude 4.6 reports one million tokens in the UI and Rust binding for both transports', () => {
  for (const model of ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-4-6-20260205']) {
    for (const caps of [modelCapabilities('claude', model), compat.capabilities('compat:claude-code', model, true)]) {
      assert.equal(caps.contextWindow, 1000000);
      assert.equal(bindingCapabilities(caps).max_context, 1000000);
    }
  }
  assert.equal(compat.capabilities('compat:claude-code', 'opus[1m]', true).contextWindow, 1000000);
  assert.equal(modelCapabilities('claude', 'claude-haiku-4-5-20251001').contextWindow, 200000);
  assert.equal(catalog.contextWindow('codex', ''), 128000);
  assert.equal(catalog.knownWindow('claude', 'custom-claude-opus-4-6'), undefined);
});

test('published context metadata takes precedence over static defaults', async () => {
  await catalog.liveModels('claude', 'fixture', async () => ({
    ok: true, json: async () => ({ data: [{ id: 'claude-fixture', max_input_tokens: 640000 }] }),
  }));
  assert.equal(modelCapabilities('claude', 'claude-fixture').contextWindow, 640000);
  assert.equal(bindingCapabilities(compat.capabilities('compat:nvidia', 'new-model', true, [], { context_length: 524288 })).max_context, 524288);
});

test('the startup gauge uses the Claude model window before server capabilities arrive', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../interface/script/state.js'), 'utf8');
  const definitions = source.slice(source.indexOf('const CONTEXT_WINDOWS'), source.indexOf('function clampGgufCtx'));
  const window = { ZaalisWorkspace: { getCapabilities: () => undefined } };
  const gauge = vm.runInNewContext(definitions + '\ncontextWindow', { window });
  assert.equal(gauge('compat:claude-code', 'claude-opus-4-6'), 1000000);
  assert.equal(gauge('claude', 'claude-sonnet-4-6'), 1000000);
  window.ZaalisWorkspace.getCapabilities = () => ({ contextWindow: 524288 });
  assert.equal(gauge('compat:nvidia', 'model'), 524288);
});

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
