'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeGgufToolMode, ggufTemplateSupportsTools, ggufUsesNativeTools } = require('../src/accounts/gguf-tools');

test('tool support is read from llama-server /props', () => {
  // Shape reported by llama.cpp b9690 for a Qwen GGUF.
  assert.equal(ggufTemplateSupportsTools({ chat_template_caps: { supports_tools: true, supports_tool_calls: true } }), true);
  assert.equal(ggufTemplateSupportsTools({ chat_template_caps: { supports_tools: false, supports_tool_calls: false } }), false);
  // Older builds: only the template text.
  assert.equal(ggufTemplateSupportsTools({ chat_template: '{%- if tools %}…{%- endif %}' }), true);
  assert.equal(ggufTemplateSupportsTools({ chat_template: '{{ messages }}' }), false);
  assert.equal(ggufTemplateSupportsTools(null), false);
  assert.equal(ggufTemplateSupportsTools({}), false);
});

test('the user choice wins over detection, auto follows it', () => {
  assert.equal(ggufUsesNativeTools('auto', true), true);
  assert.equal(ggufUsesNativeTools('auto', false), false);
  assert.equal(ggufUsesNativeTools('native', false), true);
  assert.equal(ggufUsesNativeTools('text', true), false);
  assert.equal(ggufUsesNativeTools(undefined, true), true);
  assert.equal(normalizeGgufToolMode('NATIVE'), 'native');
  assert.equal(normalizeGgufToolMode('n’importe'), 'auto');
});
