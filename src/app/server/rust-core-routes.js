// @ts-check
'use strict';

// Rust core status, capabilities and decisions.

const fs = require('fs');
const modelCatalog = require('../../accounts/model-catalog');
const compatProviders = require('../../accounts/compat-providers');
const antigravity = require('../../accounts/antigravity-cli');
const { modelCapabilities } = require('../../accounts/model-capabilities');
const { ggufUsesNativeTools } = require('../../accounts/gguf-tools');

const gguf = require('./gguf-engine'); // live state: the engine starts and stops
const { APP_VERSION, app } = require('./environment');
const { userApiKeys } = require('./accounts');
const { rustAgentBridge, taskService } = require('./services');
const { sharedConfigForUser } = require('./shared-config');
const { compatReady, subscriptionCatalog, cachedModelWindow } = require('./providers');
const { ggufModelPath, listGgufModels } = require('./gguf-engine');

// ---------------------------------------------------------------------------
// AI CHAT API
// ---------------------------------------------------------------------------

app.get('/api/rust-core/status', (req, res) => res.json(rustAgentBridge.status()));

function validEffort(facts, value) {
  if (!facts || !['compat:claude-code', 'compat:chatgpt', 'compat:antigravity'].includes(facts.provider)) return value;
  return facts.reasoning.levels.some(level => level.value === value) ? value : 0;
}

async function capabilitiesForUser(user, provider, model) {
  const id = String(provider || '').trim().toLowerCase();
  if (compatProviders.isCompat(id)) {
    const provider = compatProviders.get(id);
    if (!provider) throw Object.assign(new Error('Fournisseur de modèle inconnu.'), { status: 400 });
    const rows = provider.claudeCode || provider.oauth === 'chatgpt' ? await subscriptionCatalog(user, provider)
      : provider.antigravity ? (antigravity.publicStatus().models || []) : [];
    const row = rows.find(item => item.slug === model);
    return compatProviders.capabilities(id, model, compatReady(user, provider), row?.efforts, row || { contextWindow: cachedModelWindow(user, provider, model) });
  }
  if (!modelCatalog.PROVIDERS.some((entry) => entry.id === id)) {
    throw Object.assign(new Error('Fournisseur de modèle inconnu.'), { status: 400 });
  }
  const name = String(model || modelCatalog.SUBMODELS[id]?.[0] || '').trim();
  if (!name) throw Object.assign(new Error('Modèle requis.'), { status: 400 });
  const shared = sharedConfigForUser(user);
  const info = { ready: true };
  if (id === 'local') {
    info.ready = false;
    try {
      const url = String(shared.ollamaUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
      const answer = await fetch(`${url}/api/show`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }), signal: AbortSignal.timeout(2500),
      });
      if (answer.ok) {
        const show = await answer.json();
        info.ready = true;
        info.localCapabilities = show.capabilities || [];
        const contextEntry = Object.entries(show.model_info || {}).find(([key, value]) =>
          key.endsWith('.context_length') && Number.isFinite(Number(value)) && Number(value) >= 512);
        if (contextEntry) info.contextWindow = Number(contextEntry[1]);
      }
    } catch { /* unavailable: the previous state is kept */ }
  } else if (id === 'gguf') {
    try { info.ready = fs.existsSync(ggufModelPath(name)); } catch { info.ready = false; }
    info.contextWindow = shared.ggufCtx;
    const detected = !!gguf.engineProc && gguf.engineModelFile === name && gguf.engineToolSupport;
    info.localCapabilities = ggufUsesNativeTools(shared.ggufToolMode, detected) ? ['tools'] : [];
  } else {
    const providerInfo = modelCatalog.PROVIDERS.find((entry) => entry.id === id);
    info.ready = !!userApiKeys(user)[providerInfo.keyName];
  }
  return modelCapabilities(id, name, info);
}

app.get('/api/model-capabilities', async (req, res) => {
  try { res.json(await capabilitiesForUser(req.user, req.query.provider, req.query.model)); }
  catch (error) { res.status(error.status || 500).json({ error: error.message || String(error) }); }
});

app.post('/api/rust-core/cancel', async (req, res) => {
  try {
    const sessionId = String(req.body && req.body.sessionId || '');
    if (!sessionId) return res.status(400).json({ error: 'sessionId requis.' });
    res.json(await rustAgentBridge.cancel(req.user.id, sessionId, req.body && req.body.agentId));
  } catch (error) { res.status(error.status || 500).json({ error: error.message || String(error) }); }
});

// ---------------------------------------------------------------------------
// CODESTRALE BRIDGE — the two descriptors the companion app reads.
// ---------------------------------------------------------------------------
// Reaching either of these already proves the secret was valid and an account
// exists (the auth guard answers 401 otherwise), which is exactly how
// codestrale tells "IDE closed" from "IDE open, nobody logged in".

// GET /api/codestrale/ping -> is the bridge alive, and can models actually answer
app.get('/api/codestrale/ping', (req, res) => {
  const core = rustAgentBridge.status();
  res.json({
    ok: true,
    version: APP_VERSION,
    account: req.user ? req.user.email : null,
    // codestrale greys out the composer unless both are true: without the Rust
    // core there is no agent runtime, so no model can answer.
    rustCore: { available: !!core.available, enabled: !!core.enabled },
  });
});

// GET /api/codestrale/models -> provider -> exact models, with readiness
app.get('/api/codestrale/models', async (req, res) => {
  const shared = sharedConfigForUser(req.user);
  // Both local runtimes are optional: a missing Ollama or an empty models
  // folder must leave the cloud providers perfectly usable, so each lookup
  // degrades to an empty list instead of failing the whole catalogue.
  let ollama = [];
  try {
    const url = String(shared.ollamaUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    const answer = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(2500) });
    const data = await answer.json();
    ollama = (data.models || []).map((m) => m.name).filter(Boolean);
  } catch { /* unavailable: the previous state is kept */ }
  let gguf = [];
  try {
    gguf = listGgufModels().map((m) => m.name);
  } catch { /* models folder unreadable: none listed */ }
  res.json(modelCatalog.buildCatalog({
    keys: userApiKeys(req.user),
    ollama,
    gguf,
    ggufCtx: shared.ggufCtx,
  }));
});

// Background processes the agents started (builds, dev servers, watchers),
// listed in Agent activity with a stop button.
app.get('/api/rust-core/processes', async (req, res) => {
  try { res.json({ processes: await rustAgentBridge.processes(req.user.id) }); }
  catch (error) { res.status(error.status || 500).json({ error: error.message || String(error) }); }
});
app.post('/api/rust-core/processes/kill', async (req, res) => {
  try { res.json(await rustAgentBridge.killProcess(req.user.id, req.body?.sessionId, req.body?.processId)); }
  catch (error) { res.status(error.status || 500).json({ error: error.message || String(error) }); }
});

app.post('/api/rust-core/compact', async (req, res) => {
  try {
    const result = await rustAgentBridge.compact(req.user.id, req.body?.sessionId);
    res.json(result);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message || String(error) });
  }
});

app.post('/api/rust-core/decision', async (req, res) => {
  try {
    const result = await rustAgentBridge.decide(req.user.id, req.body || {});
    taskService.clearPending(req.user.id, req.body?.requestId);
    res.json(result || { resolved: true });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message || String(error) });
  }
});

module.exports = {
  capabilitiesForUser, validEffort,
};
