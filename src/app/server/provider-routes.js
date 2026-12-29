// @ts-check
'use strict';

// API keys and model lists.


const modelCatalog = require('../../accounts/model-catalog');
const compatProviders = require('../../accounts/compat-providers');
const vertexAi = require('../../accounts/vertex-ai');
const claudeCode = require('../../accounts/claude-code');
const antigravity = require('../../accounts/antigravity-cli');
const accountSubscriptions = require('../../accounts/account-subscriptions');

const { app } = require('./environment');
const { KEY_PROVIDERS, apiKeysStatus, encryptSecret, loadUsers, saveUsers, userApiKeys } = require('./accounts');
const { accountSession, chatgptSession, withAccountToken } = require('./account-sessions');
const {
  antigravityGuard, compatBaseUrl, compatKey, compatModelCache, modelCacheKey, compatStatus, subscriptionCatalog, userOnBeta,
} = require('./providers');

// ---------------------------------------------------------------------------
// API KEYS API (protected) — write-only vault with masked read-back
// ---------------------------------------------------------------------------
// GET  /api/keys -> { keys: { openai: { set, last4 }, ... } }   (never the key)
app.get('/api/keys', (req, res) => {
  res.json({ keys: apiKeysStatus(req.user) });
});

// PUT /api/keys  { keys: { openai: 'sk-...', anthropic: null, ... } }
// Non-empty string = set/replace (encrypted). null = delete. Absent/'' = keep.
app.put('/api/keys', (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) {
    return res.status(403).json({ error: 'Modification des cles reservee au desktop.' });
  }
  try {
    const incoming = (req.body && req.body.keys) || {};
    const users = loadUsers();
    const user = users.find((u) => u.id === req.user.id);
    if (!user) return res.status(401).json({ error: 'Authentification requise.' });
    user.apiKeys = user.apiKeys || {};
    for (const p of KEY_PROVIDERS) {
      if (!(p in incoming)) continue;
      const v = incoming[p];
      if (v === null) delete user.apiKeys[p];
      else if (typeof v === 'string' && v.trim()) user.apiKeys[p] = encryptSecret(v.trim());
    }
    saveUsers(users);
    res.json({ keys: apiKeysStatus(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
// The official programs can take seconds to answer on a cold start: the list goes
// out with what is known, and `checking` tells the interface to ask again shortly.
const CLI_WAIT_MS = 1200;
function cliChecking(user) { return userOnBeta(user) && (claudeCode.checking() || antigravity.checking()); }
app.get('/api/compat/providers', async (req, res) => {
  const waits = [];
  if (userOnBeta(req.user)) waits.push(claudeCode.cachedStatus() || claudeCode.status(), antigravity.status());
  if (chatgptSession(req.user)) waits.push(subscriptionCatalog(req.user, compatProviders.get('chatgpt')));
  let timer, late = false;
  await Promise.race([Promise.allSettled(waits), new Promise((resolve) => { timer = setTimeout(() => { late = true; resolve(null); }, CLI_WAIT_MS); })]);
  clearTimeout(timer);
  res.json({ providers: compatStatus(req.user), checking: late || cliChecking(req.user) });
});

// PUT /api/compat/keys { keys: { deepseek: 'sk-…' | null }, baseUrls: { lmstudio: 'http://…' | null } }
app.put('/api/compat/keys', (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Modification des clés réservée au desktop.' });
  try {
    const keys = (req.body && req.body.keys) || {};
    const urls = (req.body && req.body.baseUrls) || {};
    const users = loadUsers();
    const user = users.find((u) => u.id === req.user.id);
    if (!user) return res.status(401).json({ error: 'Authentification requise.' });
    user.apiKeys = user.apiKeys || {};
    user.compatUrls = user.compatUrls || {};
    const vertexBody = req.body && req.body.vertex;
    if ((('vertex' in keys) || vertexBody) && !userOnBeta(user)) return res.status(403).json({ error: 'Vertex AI est disponible uniquement sur le canal Bêta (Paramètres › Mises à jour › Canal).' });
    if (typeof keys.vertex === 'string' && keys.vertex.trim()) {
      try { vertexAi.parseCredentials(keys.vertex.trim()); } catch (error) { return res.status(400).json({ error: error.message }); }
    }
    if (vertexBody && typeof vertexBody === 'object') {
      try { user.vertexSettings = vertexAi.normalizeSettings(vertexBody); } catch (error) { return res.status(400).json({ error: error.message }); }
    }
    for (const provider of compatProviders.PROVIDERS) {
      if (provider.oauth || provider.claudeCode || provider.antigravity) continue;
      if (provider.beta && !userOnBeta(user)) continue;
      if (provider.id in keys) {
        const value = keys[provider.id];
        if (value === null) delete user.apiKeys[compatProviders.vaultName(provider.id)];
        else if (typeof value === 'string' && value.trim()) user.apiKeys[compatProviders.vaultName(provider.id)] = encryptSecret(value.trim());
      }
      if (provider.editableUrl && provider.id in urls) {
        if (urls[provider.id] === null || urls[provider.id] === '') { delete user.compatUrls[provider.id]; continue; }
        const url = compatProviders.normalizeBaseUrl(urls[provider.id]);
        if (!url) return res.status(400).json({ error: `URL invalide pour ${provider.label}.` });
        user.compatUrls[provider.id] = url;
      }
    }
    saveUsers(users);
    res.json({ providers: compatStatus(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
app.get('/api/cloud-models', async (req, res) => {
  const keys = userApiKeys(req.user);
  const catalogs = {};
  await Promise.all(modelCatalog.PROVIDERS.map(async provider => {
    if (!provider.keyName || !keys[provider.keyName]) return;
    const ids = await modelCatalog.liveModels(provider.id, keys[provider.keyName]).catch(() => []);
    if (ids.length) catalogs[provider.id] = ids;
  }));
  res.json({ catalogs });
});
app.get('/api/compat/models', async (req, res) => {
  const provider = compatProviders.get(req.query.provider);
  if (!provider) return res.status(404).json({ error: 'Fournisseur inconnu.' });
  if (provider.antigravity) {
    if (!antigravityGuard(req, res)) return;
    const { models } = await antigravity.status({ force: !!req.query.refresh });
    return res.json({ models: models.map(row => row.slug), live: models.length > 0,
      labels: Object.fromEntries(models.map(row => [row.slug, row.displayName])) });
  }
  if (provider.claudeCode || provider.oauth === 'chatgpt') {
    const rows = await subscriptionCatalog(req.user, provider, !!req.query.refresh);
    const labels = Object.fromEntries(rows.filter(row => row.displayName).map(row => [row.slug, row.displayName]));
    return res.json({ models: rows.map(row => row.slug), live: rows.length > 0,
      ...(Object.keys(labels).length ? { labels } : {}) });
  }
  const baseUrl = compatBaseUrl(req.user, provider);
  const key = compatKey(req.user, provider);
  // An account has its own catalogue: signing in again must not reuse the last one.
  const session = provider.oauth ? accountSession(req.user, provider.oauth) : null;
  const cacheKey = modelCacheKey(req.user, provider, baseUrl, key, session);
  const cached = compatModelCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000 && !req.query.refresh) return res.json({ models: cached.models, live: true });
  // Vertex AI has no OpenAI-style model list: the curated list is the catalogue.
  if (provider.vertex) return res.json({ models: provider.models, live: false });
  if (provider.oauth) {
    if (!session) return res.json({ models: provider.models, live: false });
    try {
      if (provider.oauth === 'minimax') return res.json({ models: provider.models, live: false });
      const live = await withAccountToken(req.user.id, 'xai', async (token) => {
          const answer = await fetch(`${accountSubscriptions.XAI_API}/models`, {
            headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000),
          });
          if (answer.status === 401) throw Object.assign(new Error('session expirée'), { status: 401 });
          if (!answer.ok) throw Object.assign(new Error(`HTTP ${answer.status}`), { status: answer.status });
          const data = await answer.json();
          return (data.data || []).map(item => item.id).filter(id => typeof id === 'string' && id.startsWith('grok-'));
        });
      if (!live.length) return res.json({ models: provider.models, live: false });
      compatModelCache.set(cacheKey, { at: Date.now(), models: live });
      return res.json({ models: live, live: true });
    } catch (error) {
      return res.json({ models: provider.models, live: false, error: error.status === 401 ? 'session expirée' : 'injoignable' });
    }
  }
  if (!baseUrl || (!provider.keyless && !key)) return res.json({ models: provider.models, live: false });
  try {
    const answer = await fetch(`${baseUrl}/models`, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(8000),
    });
    if (!answer.ok) return res.json({ models: provider.models, live: false, error: `HTTP ${answer.status}` });
    const data = await answer.json();
    const list = Array.isArray(data && data.data) ? data.data : Array.isArray(data && data.models) ? data.models : [];
    const live = [...new Set(list.map((item) => (typeof item === 'string' ? item : item && (item.id || item.name))).filter(Boolean).map(String))];
    const models = [...provider.models.filter((id) => live.includes(id)), ...live.filter((id) => !provider.models.includes(id)).sort()];
    const windows = new Map(list.filter(item => modelCatalog.publishedWindow(item)).map(item => [item.id || item.name, modelCatalog.publishedWindow(item)]));
    compatModelCache.set(cacheKey, { at: Date.now(), models, windows });
    res.json({ models: models.length ? models : provider.models, live: models.length > 0 });
  } catch (error) {
    res.json({ models: provider.models, live: false, error: error.name === 'TimeoutError' ? 'délai dépassé' : 'injoignable' });
  }
});
