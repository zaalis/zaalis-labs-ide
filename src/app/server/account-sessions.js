// @ts-check
'use strict';

// Subscription sessions kept in the vault: ChatGPT, Kimi, Grok.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { registerSecret } = require('../../agent/secrets-mask');
const chatgptSubscription = require('../../accounts/chatgpt-subscription');
const accountSubscriptions = require('../../accounts/account-subscriptions');

const { DATA_DIR } = require('./environment');
const { decryptSecret, encryptSecret, loadUsers, safeEqual, saveUsers } = require('./accounts');

// ---------------------------------------------------------------------------
// CHATGPT SUBSCRIPTION — account session kept in the same encrypted vault
// ---------------------------------------------------------------------------
function chatgptSession(user) {
  if (!user || !user.chatgptAuth) return null;
  try {
    const session = JSON.parse(decryptSecret(user.chatgptAuth));
    if (!session || !session.accessToken) return null;
    registerSecret('jeton ChatGPT', session.accessToken);
    registerSecret('jeton de renouvellement ChatGPT', session.refreshToken);
    if (session.idToken) registerSecret('identité ChatGPT', session.idToken);
    return session;
  } catch { return null; }
}
function storeChatgptSession(userId, session) {
  const users = loadUsers();
  const user = users.find((u) => u.id === userId);
  if (!user) throw Object.assign(new Error('Utilisateur non trouve.'), { status: 404 });
  if (session) user.chatgptAuth = encryptSecret(JSON.stringify(session));
  else delete user.chatgptAuth;
  saveUsers(users);
  return user;
}
function chatgptStatus(user) {
  const session = chatgptSession(user);
  return session
    ? { connected: true, transport: session.transport || 'legacy', email: session.email || '', plan: session.plan || '', connectedAt: session.connectedAt || '' }
    : { connected: false };
}

// A valid access token for this user. Refresh tokens are single-use, so one
// renewal at most runs per user and every concurrent caller waits for it.
// `rejected` is a token the backend just refused: it is renewed unless another
// request already did so.
const chatgptRefreshes = new Map();
async function chatgptAccessToken(userId, { rejected = '' } = {}) {
  const session = chatgptSession(loadUsers().find((u) => u.id === userId));
  if (!session) {
    throw Object.assign(new Error('Abonnement ChatGPT non connecté. Connectez-le dans Paramètres › Clés API.'), { status: 401 });
  }
  const stale = rejected ? session.accessToken === rejected : chatgptSubscription.needsRefresh(session);
  if (!stale) return session.accessToken;
  let pending = chatgptRefreshes.get(userId);
  if (!pending) {
    pending = (async () => {
      try {
        const renewed = await chatgptSubscription.refreshSession(session);
        storeChatgptSession(userId, renewed);
        return renewed.accessToken;
      } catch (error) {
        // A revoked session cannot come back: forget it so Settings shows the truth.
        if (error.relogin) storeChatgptSession(userId, null);
        throw error;
      } finally {
        chatgptRefreshes.delete(userId);
      }
    })();
    chatgptRefreshes.set(userId, pending);
  }
  return pending;
}
async function withChatgptToken(userId, call) {
  const token = await chatgptAccessToken(userId);
  try {
    return await call(token);
  } catch (error) {
    if (error.status !== 401) throw error;
    return call(await chatgptAccessToken(userId, { rejected: token }));
  }
}

// Key the Rust core presents to the loopback adapter. Drawn at launch and
// bound to one user: it opens nothing but that user's own subscription.
const CHATGPT_PROXY_SECRET = crypto.randomBytes(32);
function chatgptProxySignature(userId) {
  return crypto.createHmac('sha256', CHATGPT_PROXY_SECRET).update(String(userId)).digest('base64url');
}
function chatgptProxyKey(userId) {
  const key = `${userId}.${chatgptProxySignature(userId)}`;
  registerSecret('clé interne ChatGPT', key);
  return key;
}
function chatgptProxyUser(req) {
  const raw = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const at = raw.lastIndexOf('.');
  if (at <= 0) return null;
  const userId = raw.slice(0, at);
  if (!safeEqual(raw.slice(at + 1), chatgptProxySignature(userId))) return null;
  return loadUsers().find((u) => u.id === userId) || null;
}
function accountSession(user, provider) {
  const encrypted = user?.accountAuth?.[provider];
  if (!encrypted) return null;
  try {
    const session = JSON.parse(decryptSecret(encrypted));
    if (!session?.accessToken || session.provider !== provider) return null;
    registerSecret(`jeton ${provider}`, session.accessToken);
    registerSecret(`renouvellement ${provider}`, session.refreshToken);
    return session;
  } catch { return null; }
}
function storeAccountSession(userId, provider, session) {
  const users = loadUsers();
  const user = users.find(u => u.id === userId);
  if (!user) throw Object.assign(new Error('Utilisateur introuvable.'), { status: 404 });
  user.accountAuth = user.accountAuth || {};
  if (session) user.accountAuth[provider] = encryptSecret(JSON.stringify(session));
  else delete user.accountAuth[provider];
  saveUsers(users);
  return user;
}
const accountRefreshes = new Map();
function isCurrentAccountSession(userId, provider, expected) {
  const current = accountSession(loadUsers().find(u => u.id === userId), provider);
  return !!current && current.accessToken === expected.accessToken && current.refreshToken === expected.refreshToken;
}
async function accountAccessToken(userId, provider, rejected = '') {
  const session = accountSession(loadUsers().find(u => u.id === userId), provider);
  if (!session) throw Object.assign(new Error('Compte non connecté. Ouvrez Paramètres › Abonnements.'), { status: 401 });
  if (rejected ? session.accessToken !== rejected : !accountSubscriptions.needsRefresh(session)) return session.accessToken;
  const key = `${userId}:${provider}:${crypto.createHash('sha256').update(session.accessToken).digest('hex')}`;
  let pending = accountRefreshes.get(key);
  if (!pending) {
    pending = (async () => {
      try {
        const renewed = await accountSubscriptions.refresh(session);
        if (!isCurrentAccountSession(userId, provider, session)) {
          throw Object.assign(new Error('La connexion a changé pendant le renouvellement. Réessayez avec le compte actuellement connecté.'), { status: 401 });
        }
        storeAccountSession(userId, provider, renewed);
        return renewed.accessToken;
      } catch (error) {
        if (error.relogin && isCurrentAccountSession(userId, provider, session)) storeAccountSession(userId, provider, null);
        throw error;
      } finally { accountRefreshes.delete(key); }
    })();
    accountRefreshes.set(key, pending);
  }
  return pending;
}
async function withAccountToken(userId, provider, call) {
  const token = await accountAccessToken(userId, provider);
  try { return await call(token); }
  catch (error) {
    if (error.status !== 401) throw error;
    return call(await accountAccessToken(userId, provider, token));
  }
}
function accountStatus(user, provider) {
  const session = accountSession(user, provider);
  return session ? { connected: true, connectedAt: session.connectedAt } : { connected: false };
}
const accountFlows = new Map();
function accountKind(id) { return id === 'xai-sub' ? 'xai' : id === 'minimax-sub' ? 'minimax' : null; }
// Usage limits for the composer's usage card, for the provider actually
// selected (?provider=). Three subscriptions report something:
// - ChatGPT: the plan's quota windows (`kind: 'plan'`); its public-API
//   transport is refused by that endpoint and so answers unavailable.
// - MiniMax: the plan's 5-hour and weekly windows (`kind: 'plan'`).
// - Grok / xAI: rate limits read from the last response's headers
//   (`kind: 'rate'`) — xAI does not expose the plan's quota.
// Kept on disk so the last measure survives a restart of the IDE.
const XAI_LIMITS_FILE = path.join(DATA_DIR, 'xai-rate-limits.json');
const xaiRateLimitCache = new Map((() => {
  try { return Object.entries(JSON.parse(fs.readFileSync(XAI_LIMITS_FILE, 'utf8')) || {}); } catch { return []; }
})());
function rememberXaiRateLimits(userId, limits) {
  xaiRateLimitCache.set(userId, { ...limits, at: Date.now() });
  try { fs.writeFileSync(XAI_LIMITS_FILE, JSON.stringify(Object.fromEntries(xaiRateLimitCache))); } catch { /* a cache: rebuilt by the next answer */ }
}

module.exports = {
  accountFlows, accountKind, accountSession, accountStatus, chatgptProxyKey, chatgptProxyUser, chatgptSession, chatgptStatus,
  rememberXaiRateLimits, storeAccountSession, storeChatgptSession, withAccountToken, withChatgptToken, xaiRateLimitCache,
};
