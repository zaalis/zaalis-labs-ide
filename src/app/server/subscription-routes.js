// @ts-check
'use strict';

// Kimi, Grok and other account subscriptions.

const crypto = require('crypto');
const chatgptSubscription = require('../../accounts/chatgpt-subscription');
const accountSubscriptions = require('../../accounts/account-subscriptions');

const { app } = require('./environment');
const {
  accountFlows, accountKind, accountSession, accountStatus, chatgptSession, storeAccountSession, withAccountToken,
  withChatgptToken, xaiRateLimitCache,
} = require('./account-sessions');
const { compatStatus } = require('./providers');

app.get('/api/plan-limits', async (req, res) => {
  const provider = String(req.query.provider || '');
  try {
    if (provider === 'compat:chatgpt') {
      if (!chatgptSession(req.user)) return res.json({ available: false });
      const limits = await withChatgptToken(req.user.id, token => chatgptSubscription.fetchUsageLimits(token));
      return res.json(limits ? { available: true, kind: 'plan', ...limits } : { available: false });
    }
    if (provider === 'compat:minimax-sub') {
      if (!accountSession(req.user, 'minimax')) return res.json({ available: false });
      const limits = await withAccountToken(req.user.id, 'minimax', token => accountSubscriptions.fetchMiniMaxLimits(token));
      return res.json(limits ? { available: true, kind: 'plan', ...limits } : { available: false });
    }
    if (provider === 'compat:xai-sub') {
      const limits = xaiRateLimitCache.get(req.user.id);
      return res.json(limits ? { available: true, kind: 'rate', windows: limits.windows, measuredAt: limits.at } : { available: false, pending: true });
    }
    return res.json({ available: false });
  } catch { return res.json({ available: false }); }
});
app.get('/api/subscriptions/:provider/status', (req, res) => {
  const kind = accountKind(req.params.provider);
  if (!kind) return res.status(404).json({ error: 'Abonnement inconnu.' });
  res.json(accountStatus(req.user, kind));
});
app.post('/api/subscriptions/:provider/start', async (req, res) => {
  const kind = accountKind(req.params.provider);
  if (!kind) return res.status(404).json({ error: 'Abonnement inconnu.' });
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Connexion réservée au desktop.' });
  try {
    const flow = await accountSubscriptions.start(kind);
    for (const [id, entry] of accountFlows) if (entry.userId === req.user.id && entry.provider === kind || entry.expiresAt < Date.now()) accountFlows.delete(id);
    const flowId = crypto.randomBytes(18).toString('base64url');
    accountFlows.set(flowId, { ...flow, userId: req.user.id, nextPollAt: 0, polling: false });
    res.json({ flowId, userCode: flow.userCode, verificationUrl: flow.verificationUrl, interval: flow.interval, expiresAt: flow.expiresAt });
  } catch (error) { res.status(error.status || 502).json({ error: error.message || String(error) }); }
});
app.post('/api/subscriptions/:provider/poll', async (req, res) => {
  const kind = accountKind(req.params.provider);
  if (!kind) return res.status(404).json({ error: 'Abonnement inconnu.' });
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Action réservée au desktop.' });
  const flow = accountFlows.get(String(req.body?.flowId || ''));
  if (!flow || flow.userId !== req.user.id || flow.provider !== kind) return res.json({ status: 'expired' });
  if (flow.expiresAt < Date.now()) { accountFlows.delete(req.body.flowId); return res.json({ status: 'expired' }); }
  if (flow.polling || flow.nextPollAt > Date.now()) return res.json({ status: 'pending' });
  flow.polling = true;
  try {
    const session = await accountSubscriptions.poll(flow);
    if (accountFlows.get(String(req.body?.flowId || '')) !== flow) return res.json({ status: 'expired' });
    flow.nextPollAt = Date.now() + flow.interval * 1000;
    if (!session) return res.json({ status: 'pending', interval: flow.interval });
    accountFlows.delete(req.body.flowId);
    const user = storeAccountSession(req.user.id, kind, session);
    return res.json({ status: 'connected', account: accountStatus(user, kind), providers: compatStatus(user) });
  } catch (error) {
    if (!error.status) return res.json({ status: 'pending' });
    accountFlows.delete(req.body.flowId);
    return res.status(error.status).json({ status: 'error', error: error.message || String(error) });
  } finally { flow.polling = false; }
});
app.delete('/api/subscriptions/:provider/flows/:flowId', (req, res) => {
  const kind = accountKind(req.params.provider);
  if (!kind) return res.status(404).json({ error: 'Abonnement inconnu.' });
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Action réservée au desktop.' });
  const flow = accountFlows.get(req.params.flowId);
  if (flow && flow.userId === req.user.id && flow.provider === kind) accountFlows.delete(req.params.flowId);
  res.json({ status: 'cancelled' });
});
app.delete('/api/subscriptions/:provider/session', (req, res) => {
  const kind = accountKind(req.params.provider);
  if (!kind) return res.status(404).json({ error: 'Abonnement inconnu.' });
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Action réservée au desktop.' });
  for (const [id, flow] of accountFlows) if (flow.userId === req.user.id && flow.provider === kind) accountFlows.delete(id);
  const user = storeAccountSession(req.user.id, kind, null);
  res.json({ account: accountStatus(user, kind), providers: compatStatus(user) });
});
