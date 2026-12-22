// @ts-check
'use strict';

// Settings shared by every device of an account.

const { TERMINAL_PROFILE_IDS, DEFAULT_TERMINAL_PROFILE } = require('../../runtime/terminal-manager');
const { normalizeGgufToolMode } = require('../../accounts/gguf-tools');

const SHARED_CONFIG_DEFAULTS = {
  ollamaUrl: 'http://127.0.0.1:11434',
  ollamaModel: 'qwen3:8b',
  ggufCtx: 16384,
  ggufVariant: '',
  ggufGpuLayers: '',
  ggufToolMode: 'auto',
  terminalProfile: DEFAULT_TERMINAL_PROFILE
};
// Variantes du moteur GGUF acceptees par la configuration. Elles dependent de
// ce que llama.cpp publie pour la plateforme : Metal sur macOS, ROCm/Vulkan sur
// Linux (pas de binaire CUDA publie), CUDA/Vulkan sur Windows.
const GGUF_VARIANTS = new Set(process.platform === 'darwin'
  ? ['', 'metal', 'cpu']
  : process.platform === 'linux'
    ? ['', 'rocm', 'vulkan', 'cpu']
    : ['', 'cuda', 'vulkan', 'cpu']);
const TERMINAL_PROFILES = new Set(TERMINAL_PROFILE_IDS);

function clampSharedGgufCtx(value) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return SHARED_CONFIG_DEFAULTS.ggufCtx;
  return Math.max(512, Math.min(131072, n));
}

function sanitizeSharedConfig(input, base = SHARED_CONFIG_DEFAULTS) {
  const src = input && typeof input === 'object' ? input : {};
  /** @type {any} */
  const out = { ...SHARED_CONFIG_DEFAULTS, ...(base || {}) };
  if ('ollamaUrl' in src) {
    const v = String(src.ollamaUrl || '').trim();
    out.ollamaUrl = v || SHARED_CONFIG_DEFAULTS.ollamaUrl;
  }
  if ('ollamaModel' in src) {
    const v = String(src.ollamaModel || '').trim();
    out.ollamaModel = v || SHARED_CONFIG_DEFAULTS.ollamaModel;
  }
  if ('ggufCtx' in src) out.ggufCtx = clampSharedGgufCtx(src.ggufCtx);
  if ('ggufVariant' in src) {
    const v = String(src.ggufVariant || '').trim().toLowerCase();
    out.ggufVariant = GGUF_VARIANTS.has(v) ? v : '';
  }
  if ('terminalProfile' in src) {
    const value = String(src.terminalProfile || '').trim().toLowerCase();
    out.terminalProfile = TERMINAL_PROFILES.has(value) ? value : SHARED_CONFIG_DEFAULTS.terminalProfile;
  }
  if ('ggufGpuLayers' in src) {
    const raw = src.ggufGpuLayers;
    out.ggufGpuLayers = (raw === '' || raw === undefined || raw === null)
      ? ''
      : Math.max(0, Math.min(999, parseInt(raw, 10) || 0));
  }
  if ('ggufToolMode' in src) out.ggufToolMode = normalizeGgufToolMode(src.ggufToolMode);
  return out;
}

function sharedConfigForUser(user) {
  return sanitizeSharedConfig(user && user.sharedConfig);
}

module.exports = {
  SHARED_CONFIG_DEFAULTS, sanitizeSharedConfig, sharedConfigForUser,
};
