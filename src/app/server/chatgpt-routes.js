// @ts-check
'use strict';

// ChatGPT subscription.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const chatgptSubscription = require('../../accounts/chatgpt-subscription');
const { beginSignIn } = require('../../accounts/chatgpt-sign-in');

const { DATA_DIR, app } = require('./environment');
const { loadUsers, saveUsers } = require('./accounts');
const { chatgptSession, chatgptStatus, storeChatgptSession } = require('./account-sessions');
const { compatStatus } = require('./providers');
const { cyberObservations } = require('./internal-routes');

app.get('/api/chatgpt/status', (req, res) => res.json(chatgptStatus(req.user)));

const browserSignIns = new Map();
app.post('/api/chatgpt/sign-in', async (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Connexion réservée au desktop.' });
  try {
    browserSignIns.get(req.user.id)?.cancel();
    const hostFile = path.join(DATA_DIR, 'chatgpt-host-id');
    try { fs.writeFileSync(hostFile, `urn:uuid:${crypto.randomUUID()}`, { mode: 0o600, flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const flow = await beginSignIn({ hostId: fs.readFileSync(hostFile, 'utf8').trim(), previous: chatgptSession(req.user), onSession: session => storeChatgptSession(req.user.id, session) });
    const flowId = crypto.randomBytes(18).toString('base64url');
    browserSignIns.set(req.user.id, { ...flow, flowId });
    res.json({ flowId, verificationUrl: flow.verificationUrl, interval: flow.interval, expiresAt: flow.expiresAt });
  } catch (e) { res.status(e.status || 502).json({ error: e.message }); }
});
app.post('/api/chatgpt/sign-in/status', (req, res) => {
  const flow = browserSignIns.get(req.user.id);
  if (!flow || flow.flowId !== req.body?.flowId) return res.json({ status: 'expired' });
  const result = flow.poll();
  const user = loadUsers().find(u => u.id === req.user.id);
  res.json({ ...result, ...(result.status === 'connected' ? { account: chatgptStatus(user), providers: compatStatus(user) } : {}) });
});
app.delete('/api/chatgpt/sign-in', (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Action réservée au desktop.' });
  browserSignIns.get(req.user.id)?.cancel(); browserSignIns.delete(req.user.id); res.json({ success: true });
});

app.get('/api/openai/access', (req, res) => res.json({ program: req.user.cyberProgram || 'standard', lastRequest: cyberObservations.get(req.user.id) || null }));
app.put('/api/openai/access', (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Action réservée au desktop.' });
  if (!['standard', 'daybreak_blue', 'daybreak_red'].includes(req.body?.program)) return res.status(400).json({ error: 'Programme invalide.' });
  const users = loadUsers(), user = users.find(u => u.id === req.user.id);
  user.cyberProgram = req.body.program; saveUsers(users); cyberObservations.delete(user.id);
  res.json({ program: user.cyberProgram });
});
// Sign-in with a code typed on auth.openai.com. The device id stays here; the
// interface only ever holds the code to show and an opaque flow id.
const chatgptFlows = new Map();
app.post('/api/chatgpt/device-start', async (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Connexion réservée au desktop.' });
  try {
    const flow = await chatgptSubscription.requestDeviceCode();
    for (const [id, entry] of chatgptFlows) {
      if (entry.userId === req.user.id || entry.expiresAt < Date.now()) chatgptFlows.delete(id);
    }
    const flowId = crypto.randomBytes(18).toString('base64url');
    chatgptFlows.set(flowId, { ...flow, userId: req.user.id, nextPollAt: 0, polling: false });
    res.json({ flowId, userCode: flow.userCode, verificationUrl: flow.verificationUrl, interval: flow.interval, expiresAt: flow.expiresAt });
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || String(error) });
  }
});

// POST /api/chatgpt/device-poll { flowId } -> { status: pending | connected | expired }
app.post('/api/chatgpt/device-poll', async (req, res) => {
  const flowId = String((req.body && req.body.flowId) || '');
  const flow = chatgptFlows.get(flowId);
  if (!flow || flow.userId !== req.user.id) return res.json({ status: 'expired' });
  if (Date.now() > flow.expiresAt) { chatgptFlows.delete(flowId); return res.json({ status: 'expired' }); }
  // OpenAI sets the polling pace; a hurried interface is simply told to wait.
  if (flow.polling || Date.now() < flow.nextPollAt) return res.json({ status: 'pending' });
  flow.polling = true;
  try {
    const session = await chatgptSubscription.pollDeviceCode(flow);
    flow.nextPollAt = Date.now() + flow.interval * 1000 - 500;
    if (!session) return res.json({ status: 'pending' });
    chatgptFlows.delete(flowId);
    const user = storeChatgptSession(req.user.id, session);
    res.json({ status: 'connected', account: chatgptStatus(user), providers: compatStatus(user) });
  } catch (error) {
    // A network blip is not a refusal: the interface keeps waiting.
    if (!error.status) return res.json({ status: 'pending' });
    chatgptFlows.delete(flowId);
    res.status(error.status).json({ status: 'error', error: error.message || String(error) });
  } finally {
    flow.polling = false;
  }
});

app.delete('/api/chatgpt/session', (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Action réservée au desktop.' });
  try {
    browserSignIns.get(req.user.id)?.cancel(); browserSignIns.delete(req.user.id);
    for (const [id, entry] of chatgptFlows) if (entry.userId === req.user.id) chatgptFlows.delete(id);
    const user = storeChatgptSession(req.user.id, null);
    res.json({ account: chatgptStatus(user), providers: compatStatus(user) });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message || String(error) });
  }
});
