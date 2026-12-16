'use strict';

// How a GGUF model calls tools. llama.cpp (started with --jinja) parses native
// tool calls when the model's chat template declares tool support; otherwise
// the Rust core teaches the model a JSON text protocol. Cloud providers and
// Ollama never go through this module.

const GGUF_TOOL_MODES = Object.freeze(['auto', 'native', 'text']);

function normalizeGgufToolMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  return GGUF_TOOL_MODES.includes(mode) ? mode : 'auto';
}

// Whether the loaded model's chat template supports tools, from llama-server's
// `/props`. Recent builds report `chat_template_caps.supports_tools`; older ones
// only expose the template, which then has to mention `tools`.
function ggufTemplateSupportsTools(props) {
  if (!props || typeof props !== 'object') return false;
  const caps = props.chat_template_caps;
  if (caps && typeof caps === 'object' && 'supports_tools' in caps) {
    return caps.supports_tools === true || caps.supports_tool_calls === true;
  }
  return typeof props.chat_template === 'string' && /\btools\b/.test(props.chat_template);
}

// Final decision for one model: the user's choice wins; in `auto`, native only
// when the running engine serves this very model and its template supports tools.
function ggufUsesNativeTools(mode, detected) {
  const choice = normalizeGgufToolMode(mode);
  if (choice === 'native') return true;
  if (choice === 'text') return false;
  return detected === true;
}

module.exports = { GGUF_TOOL_MODES, normalizeGgufToolMode, ggufTemplateSupportsTools, ggufUsesNativeTools };
