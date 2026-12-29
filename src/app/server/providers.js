// @ts-check
'use strict';

// Which model providers an account can use, and how.

const { registerSecret } = require('../../agent/secrets-mask');
const compatProviders = require('../../accounts/compat-providers');
const vertexAi = require('../../accounts/vertex-ai');
const claudeCode = require('../../accounts/claude-code');
const antigravity = require('../../accounts/antigravity-cli');
const claudeFallback = require('../../accounts/claude-fallback');
const chatgptSubscription = require('../../accounts/chatgpt-subscription');

const { PORT } = require('./environment');
const { decryptSecret, userApiKeys } = require('./accounts');
const { browserHost, openInExternalBrowser, openInIntegratedBrowser } = require('./web-tools');
const { accountSession, chatgptProxyKey, chatgptSession, withChatgptToken } = require('./account-sessions');

// The Claude limit was reached and the user allowed a switch: the same request goes
// to the chosen (or automatic) provider and its answer is streamed back as is.
// `source` says which subscription hit its limit: Claude (default) or Gemini (Antigravity).
const FALLBACK_SOURCES = {
  'claude-code': { key: 'claudeCode', label: 'Claude', adapter: () => claudeCode },
  antigravity: { key: 'antigravity', label: 'Gemini', adapter: () => antigravity },
};
// Beta features (Vertex AI…) exist only for accounts on the beta channel.
function userOnBeta(user) { return !!user && user.updateChannel === 'beta'; }
function availableCompatProviders(user) { return compatProviders.PROVIDERS.filter((provider) => !provider.beta || userOnBeta(user)); }

// Vertex AI: pasted credentials (encrypted like a key) or, on request, the
// gcloud Application Default Credentials of this PC. Returns null when none
// is usable; never throws, the status must stay readable.
function vertexSettings(user) {
  try { return vertexAi.normalizeSettings((user && user.vertexSettings) || {}); }
  catch { return { location: 'global', project: '', useAdc: false }; }
}
function vertexCredentials(user) {
  const provider = compatProviders.get('vertex');
  const pasted = compatKey(user, provider);
  const settings = vertexSettings(user);
  const raw = pasted || (settings.useAdc ? vertexAi.readAdc() : '');
  if (!raw) return null;
  try {
    const credentials = vertexAi.parseCredentials(raw);
    const project = settings.project || credentials.project;
    return project ? { credentials, project, location: settings.location, source: pasted ? 'key' : 'adc' } : null;
  } catch { return null; }
}

// OpenAI-compatible providers: keys live in the same encrypted vault as the
// built-in ones (`compat:<id>`), URLs of self-hosted entries in compatUrls.
function compatBaseUrl(user, provider) {
  const saved = user && user.compatUrls && user.compatUrls[provider.id];
  return provider.editableUrl && saved ? saved : provider.baseUrl;
}
function compatKey(user, provider) {
  const enc = user && user.apiKeys && user.apiKeys[compatProviders.vaultName(provider.id)];
  const value = enc ? decryptSecret(enc) : '';
  if (value) registerSecret(`clé ${provider.id}`, value);
  return value;
}
// Claude subscription (beta): ready once the official Claude Code program is
// installed and signed in with a subscription, unless the user switched it off.
function claudeCodeEnabled(user) { return !user || !user.claudeCode || user.claudeCode.enabled !== false; }
function antigravityEnabled(user) { return user?.antigravity?.enabled !== false; }
function claudeCodeReady(user) {
  const state = claudeCode.cachedStatus();
  return !!(state && state.ready) && claudeCodeEnabled(user);
}
function compatReady(user, provider) {
  if (provider.beta && !userOnBeta(user)) return false;
  if (provider.vertex) return !!vertexCredentials(user);
  if (provider.claudeCode) return claudeCodeReady(user);
  if (provider.antigravity) return antigravityEnabled(user) && !!antigravity.publicStatus().ready;
  if (provider.oauth) return provider.oauth === 'chatgpt' ? !!chatgptSession(user) : !!accountSession(user, provider.oauth);
  if (!compatBaseUrl(user, provider)) return false;
  return provider.keyless ? true : !!compatKey(user, provider);
}
function fallbackInfo(list, user, sourceId) {
  const source = FALLBACK_SOURCES[sourceId];
  const setting = claudeFallback.normalize(user && user[source.key] && user[source.key].fallback);
  return {
    fallback: setting,
    fallbackTarget: claudeFallback.pickFallback(list, { ...setting, enabled: true }, sourceId),
    fallbackChoices: claudeFallback.candidates(list, sourceId).map((item) => ({ id: item.id, label: item.label, models: item.models.slice(0, 80), kind: item.oauth || item.vertex || item.subscription ? 'subscription' : 'api' })),
    lastFallback: source.adapter().lastFallbackNote(),
  };
}
function compatStatus(user) {
  const list = compatStatusBase(user);
  const entry = list.find((item) => item.claudeCode);
  if (entry) Object.assign(entry.claudeCode, { quota: claudeCode.quotaSnapshot(), ...fallbackInfo(list, user, 'claude-code') });
  const gemini = list.find((item) => item.antigravity);
  if (gemini) Object.assign(gemini.antigravity, fallbackInfo(list, user, 'antigravity'));
  return list;
}
function compatStatusBase(user) {
  return availableCompatProviders(user).map((provider) => {
    const key = compatKey(user, provider);
    const status = {
      id: provider.id, label: provider.label, baseUrl: compatBaseUrl(user, provider),
      defaultUrl: provider.baseUrl, models: provider.models,
      keyless: !!provider.keyless, editableUrl: !!provider.editableUrl, local: !!provider.local,
      key: { set: !!key, last4: key ? key.slice(-4) : '' },
      // Keyless local servers only count once the user saved them explicitly.
      configured: provider.keyless ? !!(user.compatUrls && user.compatUrls[provider.id]) || !!key : !!key,
    };
    if (provider.vertex) {
      const settings = vertexSettings(user), resolved = vertexCredentials(user);
      let credentialType = '';
      try { credentialType = key ? vertexAi.parseCredentials(key).type : ''; } catch { /* unreadable credentials: shown as not configured */ }
      status.key.last4 = '';
      status.beta = true;
      status.subscription = true; // listed with the other subscriptions in Settings and in the model list
      status.vertex = { project: settings.project, location: settings.location, useAdc: settings.useAdc,
        adcAvailable: !!vertexAi.readAdc(), credentialType, resolvedProject: resolved ? resolved.project : '' };
      status.configured = !!resolved;
    }
    if (provider.claudeCode) {
      const state = claudeCode.cachedStatus() || {};
      status.key.last4 = '';
      status.beta = true;
      status.subscription = true;
      status.claudeCode = { enabled: claudeCodeEnabled(user), installed: !!state.installed, version: state.version || '', loggedIn: !!state.loggedIn,
        ready: !!state.ready, checking: claudeCode.checking(), reason: state.reason || 'unknown', plan: state.plan || '', account: state.account || '', installHint: claudeCode.INSTALL_HINT,
        latest: state.latest || '', updateAvailable: !!state.updateAvailable, canAutoInstall: !!state.canAutoInstall,
        loginBrowser: claudeLoginBrowser(user), ideBrowser: browserHost.available(),
        billing: state.billing || '', lastUse: claudeCode.lastBilling() };
      status.configured = claudeCodeReady(user);
    }
    if (provider.antigravity) {
      const state = antigravity.publicStatus();
      status.key = { set: false, last4: '' };
      status.beta = true;
      status.subscription = true;
      status.antigravity = { ...state, checking: antigravity.checking(), enabled: antigravityEnabled(user) };
      status.models = (state.models || []).map(model => model.slug);
      status.configured = antigravityEnabled(user) && !!state.ready;
    }
    if (provider.oauth) {
      // Signed in with an account instead of a key.
      status.oauth = provider.oauth;
      status.configured = provider.oauth === 'chatgpt' ? !!chatgptSession(user) : !!accountSession(user, provider.oauth);
      if (provider.oauth === 'chatgpt') {
        const session = chatgptSession(user);
        status.connectedAt = session?.connectedAt;
        const cached = subscriptionCache.get(subscriptionKey(user, provider, session));
        status.models = cached?.expires > Date.now() ? cached.models || [] : [];
      }
    }
    return status;
  });
}
// Every configured endpoint goes to the daemon at once, so switching provider
// does not restart it. The keys travel as separate environment variables.
function compatEndpointsFor(user) {
  // The subscriptions run by an official program stay listed while its state is
  // read again: their loopback adapter checks it and explains what is missing,
  // whereas an endpoint that comes and goes would restart the core each time.
  const usable = (entry) => entry.configured || entry.claudeCode?.enabled || entry.antigravity?.enabled;
  const endpoints = compatStatus(user).filter((entry) => usable(entry) && entry.baseUrl).map((entry) => (entry.claudeCode || entry.antigravity
    // The official Claude Code program runs behind the loopback adapter.
    ? { id: entry.id, base_url: `http://127.0.0.1:${PORT}/api/internal/${entry.id}/v1`, key: chatgptProxyKey(user.id) }
    : entry.vertex
    // Google Cloud credentials stay here: the daemon calls the loopback adapter.
    ? { id: entry.id, base_url: `http://127.0.0.1:${PORT}/api/internal/vertex/v1`, key: chatgptProxyKey(user.id) }
    : entry.oauth
    // The daemon reaches the subscription through the loopback adapter above.
    ? { id: entry.id, base_url: `http://127.0.0.1:${PORT}/api/internal/${entry.oauth === 'chatgpt' ? 'chatgpt' : `subscription/${entry.id}`}/v1`, key: chatgptProxyKey(user.id) }
    : { id: entry.id, base_url: entry.baseUrl, key: compatKey(user, compatProviders.get(entry.id)) || '' }));
  if (userApiKeys(user).openai) endpoints.push({ id: 'openai-responses', base_url: `http://127.0.0.1:${PORT}/api/internal/openai/v1`, key: chatgptProxyKey(user.id) });
  return endpoints;
}
function providerBinding(provider, model) {
  if (provider === 'codex' && /^(gpt-(?:5|6|daybreak)|o[134])/.test(String(model || ''))) return { provider: 'compat', model: `openai-responses::${model}` };
  return compatProviders.binding(provider, model);
}
// Settings: state of the Claude subscription, sign-in and on/off switch.
function claudeCodeGuard(req, res, { write = false } = {}) {
  if (!userOnBeta(req.user)) { res.status(403).json({ error: 'L’abonnement Claude est disponible uniquement sur le canal Bêta (Paramètres › Mises à jour › Canal).', code: 'not_beta' }); return false; }
  if (write && (req.isMobile || req.isBrowser || req.isTunnel)) { res.status(403).json({ error: 'Action réservée au desktop.' }); return false; }
  return true;
}
function antigravityGuard(req, res, write = false) {
  if (!userOnBeta(req.user)) { res.status(403).json({ error: 'Antigravity est disponible sur le canal Bêta.' }); return false; }
  if (write && (req.isMobile || req.isBrowser || req.isTunnel)) { res.status(403).json({ error: 'Action réservée au desktop.' }); return false; }
  return true;
}
// Where the Claude sign-in page opens: the IDE browser (default when it is
// running) or the Windows default one. The choice is remembered per user.
function claudeLoginBrowser(user) {
  const saved = user && user.claudeCode && user.claudeCode.loginBrowser;
  const ide = browserHost.available();
  return saved === 'system' || !ide ? 'system' : 'ide';
}
async function openClaudeLoginPage(url) {
  const opened = await openInIntegratedBrowser(url);
  if (opened.ok) return 'ide';
  return openInExternalBrowser(url) ? 'system' : '';
}
function claudeLoginCodeInTabs() {
  for (const tab of browserHost.tabs()) { const code = claudeCode.codeFromUrl(tab.url); if (code) return code; }
  return '';
}
// GET /api/compat/models?provider=deepseek -> live /models of that provider,
// fetched from this PC with the user's own key.
const compatModelCache = new Map();
function modelCacheKey(user, provider, baseUrl, key, session) {
  return require('node:crypto').createHash('sha256').update(`${user.id}|${provider.id}|${baseUrl}|${key}|${session ? session.connectedAt : ''}`).digest('hex');
}
function cachedModelWindow(user, provider, model) {
  const session = provider.oauth ? accountSession(user, provider.oauth) : null;
  const entry = compatModelCache.get(modelCacheKey(user, provider, compatBaseUrl(user, provider), compatKey(user, provider), session));
  if (entry && Date.now() - entry.at < 600000) return entry.windows?.get(model);
}

const subscriptionCache = new Map();
function subscriptionKey(user, provider, session) {
  return JSON.stringify([user.id, provider.id, session?.connectedAt, session?.account, session?.version]);
}
async function subscriptionCatalog(user, provider, refresh = false) {
  const claude = provider.claudeCode;
  if (claude && (!userOnBeta(user) || !claudeCodeEnabled(user))) return [];
  const session = claude ? await claudeCode.status() : chatgptSession(user);
  if (!session || (claude && !claudeCodeReady(user))) return [];
  const key = subscriptionKey(user, provider, session);
  const cached = subscriptionCache.get(key);
  if (cached && (!refresh || cached.pending) && Date.now() < cached.expires) return cached.rows;
  const entry = { pending: true, expires: Date.now() + 600000 };
  entry.rows = (async () => {
    if (claude) return claudeCode.modelCatalog();
    let rows = [];
    await withChatgptToken(user.id, token => chatgptSubscription.listModels(token, {
      publicApi: session.transport === 'public', onCatalog: list => { rows = list; },
    }));
    return rows;
  })().catch(() => []).then(rows => {
    entry.pending = false;
    entry.models = rows.map(row => row.slug);
    if (!rows.length) entry.expires = Date.now() + 15000;
    return rows;
  });
  for (const [id, old] of subscriptionCache) if (old.expires < Date.now()) subscriptionCache.delete(id);
  subscriptionCache.set(key, entry);
  return entry.rows;
}

module.exports = {
  FALLBACK_SOURCES, antigravityEnabled, antigravityGuard, claudeCodeEnabled, claudeCodeGuard, claudeLoginBrowser,
  claudeLoginCodeInTabs, compatBaseUrl, compatEndpointsFor, compatKey, compatModelCache, modelCacheKey, cachedModelWindow, compatReady, compatStatus,
  openClaudeLoginPage, providerBinding, subscriptionCatalog, userOnBeta, vertexCredentials,
};
