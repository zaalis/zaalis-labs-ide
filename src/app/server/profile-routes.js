// @ts-check
'use strict';

// Preferences, integrations, profile, settings, usage.

const { DEFAULT_TERMINAL_PROFILE } = require('../../runtime/terminal-manager');

const { DATA_DIR, app } = require('./environment');
const { loadUsers, saveUsers, userApiKeys } = require('./accounts');
const { githubIntegration, messengers, rustAgentBridge, terminalManager } = require('./services');
const { sanitizeSharedConfig, sharedConfigForUser } = require('./shared-config');
const { openInExternalBrowser } = require('./web-tools');
const { compatStatus, userOnBeta } = require('./providers');

// Per-account preference survives logout and application reinstalls because
// users.json lives in the stable user data directory.
const UI_PERMISSION_MODES = new Set(['plan', 'supervised', 'semi', 'auto']);
// "Ignorer les permissions" can be chosen but is never stored: it ends with the app.
const LIVE_PERMISSION_MODES = new Set([...UI_PERMISSION_MODES, 'bypass']);
app.get('/api/preferences', (req, res) => {
  res.json({ permissionMode: UI_PERMISSION_MODES.has(req.user.permissionMode) ? req.user.permissionMode : 'supervised',
    // null: never chosen on this server yet (the interface may still hold an older local choice).
    updateChannel: ['stable', 'beta'].includes(req.user.updateChannel) ? req.user.updateChannel : null });
});
// Either field may be sent alone. The update channel also gates beta features
// (Vertex AI…), so the server, not only the interface, must know it.
app.put('/api/preferences', (req, res) => {
  const body = req.body || {};
  const hasMode = body.permissionMode !== undefined, hasChannel = body.updateChannel !== undefined;
  const permissionMode = String(body.permissionMode || '');
  const updateChannel = String(body.updateChannel || '');
  if (!hasMode && !hasChannel) return res.status(400).json({ error: 'Aucune préférence à enregistrer.' });
  if (hasMode && !LIVE_PERMISSION_MODES.has(permissionMode)) return res.status(400).json({ error: 'Mode invalide.' });
  if (hasChannel && !['stable', 'beta'].includes(updateChannel)) return res.status(400).json({ error: 'Canal invalide.' });
  if (hasChannel && (req.isMobile || req.isBrowser || req.isTunnel)) return res.status(403).json({ error: 'Changement de canal réservé au desktop.' });
  const users = loadUsers();
  const user = users.find((entry) => entry.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'Utilisateur introuvable.' });
  if (hasMode && permissionMode !== 'bypass') user.permissionMode = permissionMode;
  if (hasChannel) user.updateChannel = updateChannel;
  saveUsers(users);
  // The mode applies at once to the tasks already running.
  if (hasMode) rustAgentBridge.setPermissionMode(req.user.id, permissionMode).catch(() => {});
  res.json({ permissionMode: UI_PERMISSION_MODES.has(user.permissionMode) ? user.permissionMode : 'supervised',
    updateChannel: userOnBeta(user) ? 'beta' : 'stable', providers: compatStatus(user) });
});

// GitHub credentials stay in the encrypted server vault, never in agent prompts.
app.get('/api/integrations/messengers/:provider', (req, res) => {
  if (!['telegram', 'whatsapp'].includes(req.params.provider)) return res.status(404).json({ error: 'Intégration inconnue.' });
  res.json(messengers.status(req.user.id, req.params.provider));
});
app.post('/api/integrations/messengers/:provider', async (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Connexion réservée à l’IDE sur ce PC.' });
  const provider = req.params.provider, body = req.body || {};
  if (!['telegram', 'whatsapp'].includes(provider)) return res.status(404).json({ error: 'Intégration inconnue.' });
  try {
    let result;
    if (body.action === 'settings') result = messengers.settings(req.user.id, { ...body, provider });
    else if (body.action === 'configure' && provider === 'telegram') result = await messengers.configureTelegram(req.user.id, body.token);
    else if (body.action === 'disconnect') result = await messengers.stop(req.user.id, provider, true);
    else if (body.action === 'test') result = await messengers.test(req.user.id, provider);
    else if (body.action === 'reset' && provider === 'telegram') result = await messengers.resetTelegram(req.user.id);
    else if (body.action === 'mode' && provider === 'whatsapp') result = await messengers.whatsappMode(req.user.id, body);
    else if (body.action === 'start') {
      result = provider === 'telegram' ? await messengers.startTelegram(req.user.id) : await messengers.startWhatsApp(req.user.id);
      if (result.url) result.opened = openInExternalBrowser(result.url);
    } else throw Error('Action invalide.');
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/integrations/github', (req, res) => res.json(githubIntegration.status(req.user.id)));
app.get('/api/integrations/github/repos', async (req, res) => {
  try { res.json(await githubIntegration.repos(req.user.id)); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/integrations/github', async (req, res) => {
  // Account and repository permissions are changed only from the IDE on this PC.
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Connexion réservée à l’IDE sur ce PC.' });
  try {
    const body = req.body || {};
    let result;
    if (body.action === 'connect') result = await githubIntegration.connect(req.user.id, body.token);
    else if (body.action === 'disconnect') result = githubIntegration.disconnect(req.user.id);
    else if (body.action === 'configure') result = githubIntegration.configure(req.user.id, body.clientId);
    else if (body.action === 'cancel') result = githubIntegration.cancel(req.user.id);
    else if (body.action === 'start') {
      result = await githubIntegration.start(req.user.id);
      result.opened = openInExternalBrowser(result.url);
    }
    else if (body.action === 'open') {
      result = { opened: openInExternalBrowser('https://github.com/login/device') };
    }
    else if (body.action === 'poll') result = await githubIntegration.poll(req.user.id);
    else if (body.action === 'permission') result = await githubIntegration.permission(req.user.id, body);
    else throw Error('Action invalide.');
    if (['connect', 'disconnect', 'permission'].includes(body.action) || (body.action === 'poll' && result.connected)) {
      const active = rustAgentBridge.clients.get(req.user.id);
      if (active) { await active.client.stop(); rustAgentBridge.clients.delete(req.user.id); }
    }
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Update profile
app.post('/api/profile', (req, res) => {
  const { pseudo, photo } = req.body || {};
  const users = loadUsers();
  const userIdx = users.findIndex((u) => u.id === req.user.id);
  if (userIdx === -1) return res.status(404).json({ error: 'Utilisateur non trouve.' });

  const currentPseudo = String(pseudo || '').trim();
  users[userIdx].profile = {
    pseudo: currentPseudo || req.user.email.split('@')[0],
    photo: String(photo || '')
  };
  saveUsers(users);
  res.json({ success: true, profile: users[userIdx].profile });
});

// Shared local runtime settings used by both the desktop IDE and the CLI.
// This intentionally covers hardware/local-model settings, not UI state.
require('../../services/project-clone').mountProjectClone(app);

app.get('/api/config', (req, res) => {
  res.json({
    configured: !!(req.user && req.user.sharedConfig),
    config: sharedConfigForUser(req.user),
    terminalProfiles: terminalManager.profiles(),
    defaultTerminalProfile: DEFAULT_TERMINAL_PROFILE
  });
});
app.get('/api/token-profile', (req,res) => res.json({profile:req.user.profile || {}, banner:req.user.usageBanner || ''}));
app.post('/api/token-profile', (req,res) => {
  const banner=req.body?.banner;
  if(typeof banner !== 'string' || banner.length>2000000 || (banner && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(banner))) return res.status(400).json({error:'Image de bannière invalide ou trop grande.'});
  const users=loadUsers(),user=users.find(u=>u.id===req.user.id);
  if(!user)return res.status(404).json({error:'Compte introuvable.'});
  user.usageBanner=banner;saveUsers(users);res.json({success:true});
});
app.get('/api/usage', async (req,res) => {
  try { const from=Number(req.query.from),to=Number(req.query.to);
    if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<0||to<=from||to-from>367*86400000)throw new Error('Période invalide.');
    // Local calendar: "ms:offsetMinutes" transitions computed by the client.
    const zone=String(req.query.zone||'').split(',').filter(Boolean).slice(0,2000).map(item=>item.split(':').map(Number))
      .filter(([at,offset])=>Number.isSafeInteger(at)&&Number.isInteger(offset)&&Math.abs(offset)<=18*60).map(([at,offset])=>[at,offset*60000]);
    const value=await rustAgentBridge.usage(req.user.id,userApiKeys(req.user),from,to,zone);
    value.comparison=require('../../laboratory/engine-comparison').comparisonSummary(DATA_DIR,req.user.id,from,to);
    res.json(value);
  } catch(e){res.status(400).json({error:e.message});}
});
app.put('/api/config', (req, res) => {
  try {
    if (req.isMobile) return res.status(403).json({ error: 'Action indisponible en mode mobile.' });
    const users = loadUsers();
    const userIdx = users.findIndex((u) => u.id === req.user.id);
    if (userIdx === -1) return res.status(404).json({ error: 'Utilisateur non trouve.' });
    const current = sharedConfigForUser(users[userIdx]);
    users[userIdx].sharedConfig = sanitizeSharedConfig((req.body && req.body.config) || {}, current);
    saveUsers(users);
    res.json({ success: true, config: users[userIdx].sharedConfig });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
