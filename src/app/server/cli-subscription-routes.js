// @ts-check
'use strict';

// Claude Code and Antigravity, driven by their CLI.

const claudeCode = require('../../accounts/claude-code');
const antigravity = require('../../accounts/antigravity-cli');
const claudeFallback = require('../../accounts/claude-fallback');

const { app } = require('./environment');
const { loadUsers, saveUsers } = require('./accounts');
const { browserHost } = require('./web-tools');
const {
  antigravityGuard, claudeCodeEnabled, claudeCodeGuard, claudeLoginBrowser, claudeLoginCodeInTabs, compatStatus,
  openClaudeLoginPage,
} = require('./providers');

app.get('/api/antigravity/status', async (req, res) => {
  if (!antigravityGuard(req, res)) return;
  const job = antigravity.publicJob();
  if (job?.state !== 'running') await antigravity.status({ force: req.query.refresh === '1' });
  res.json({ job, providers: compatStatus(req.user) });
});
app.post('/api/antigravity/action', (req, res) => {
  if (!antigravityGuard(req, res, true)) return;
  const action = req.body?.action;
  if (!['install', 'update', 'login', 'logout'].includes(action)) return res.status(400).json({ error: 'Action inconnue.' });
  try { res.status(202).json({ job: antigravity.start(action) }); }
  catch { res.status(409).json({ error: 'Action indisponible pour Antigravity CLI.' }); }
});
app.delete('/api/antigravity/action', (req, res) => {
  if (!antigravityGuard(req, res, true)) return;
  res.json({ job: antigravity.cancel() });
});
app.put('/api/antigravity/enabled', (req, res) => {
  if (!antigravityGuard(req, res, true)) return;
  const users = loadUsers();
  const user = users.find(entry => entry.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'Utilisateur introuvable.' });
  user.antigravity = { ...(user.antigravity || {}), enabled: req.body?.enabled !== false };
  saveUsers(users);
  res.json({ providers: compatStatus(user) });
});
app.post('/api/antigravity/diagnose', async (req, res) => {
  if (!antigravityGuard(req, res, true)) return;
  if (antigravity.publicJob()?.state === 'running') return res.status(409).json({ error: 'Une action Antigravity est en cours.' });
  try { res.json({ ...(await antigravity.diagnose()), providers: compatStatus(req.user) }); }
  catch (error) { res.status(500).json({ error: 'Le diagnostic a échoué : ' + (error.message || error) }); }
});
app.put('/api/antigravity/fallback', (req, res) => {
  if (!antigravityGuard(req, res, true)) return;
  const users = loadUsers();
  const user = users.find(entry => entry.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'Utilisateur introuvable.' });
  const next = claudeFallback.normalize(req.body);
  if (next.enabled && next.mode === 'custom') {
    const choice = claudeFallback.candidates(compatStatus(user), 'antigravity').find(item => item.id === next.provider);
    if (!choice) return res.status(400).json({ error: 'Ce fournisseur n’est pas configuré : choisissez-en un autre ou le mode automatique.' });
  }
  user.antigravity = { ...(user.antigravity || {}), fallback: next };
  saveUsers(users);
  res.json({ fallback: next, providers: compatStatus(user) });
});
app.get('/api/claude-code/status', async (req, res) => {
  if (!claudeCodeGuard(req, res)) return;
  const state = await claudeCode.status({ force: req.query.refresh === '1' });
  res.json({ ...state, path: undefined, enabled: claudeCodeEnabled(req.user), installHint: claudeCode.INSTALL_HINT, providers: compatStatus(req.user) });
});
app.post('/api/claude-code/login', (req, res) => {
  if (!claudeCodeGuard(req, res, { write: true })) return;
  const asked = req.body && ['ide', 'system'].includes(req.body.browser) ? req.body.browser : claudeLoginBrowser(req.user);
  try { res.status(201).json(claudeCode.startLogin({ browser: asked === 'ide' && browserHost.available() ? 'ide' : 'system', openUrl: openClaudeLoginPage, findCode: claudeLoginCodeInTabs })); }
  catch (error) { res.status(error.status || 500).json({ error: error.message, code: error.code }); }
});
app.post('/api/claude-code/login/code', (req, res) => {
  if (!claudeCodeGuard(req, res, { write: true })) return;
  try { res.json(claudeCode.submitLoginCode(String(req.body && req.body.id || ''), String(req.body && req.body.code || ''))); }
  catch (error) { res.status(error.status || 500).json({ error: error.message, code: error.code }); }
});
app.put('/api/claude-code/login-browser', (req, res) => {
  if (!claudeCodeGuard(req, res, { write: true })) return;
  const choice = req.body && req.body.browser;
  if (!['ide', 'system'].includes(choice)) return res.status(400).json({ error: 'Choix invalide.' });
  const users = loadUsers();
  const user = users.find((entry) => entry.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'Utilisateur introuvable.' });
  user.claudeCode = { ...(user.claudeCode || {}), loginBrowser: choice };
  saveUsers(users);
  res.json({ loginBrowser: claudeLoginBrowser(user), providers: compatStatus(user) });
});
app.get('/api/claude-code/login', async (req, res) => {
  if (!claudeCodeGuard(req, res)) return;
  const flow = claudeCode.loginState(String(req.query.id || ''));
  res.json({ ...flow, ...(flow.state === 'connected' ? { providers: compatStatus(req.user) } : {}) });
});
app.delete('/api/claude-code/login', (req, res) => {
  if (!claudeCodeGuard(req, res, { write: true })) return;
  res.json(claudeCode.cancelLogin());
});
app.post('/api/claude-code/install', (req, res) => {
  if (!claudeCodeGuard(req, res, { write: true })) return;
  try { res.status(202).json(claudeCode.startInstall(req.body && req.body.action)); } catch (error) { res.status(error.status || 500).json({ error: error.message, code: error.code }); }
});
app.get('/api/claude-code/install', async (req, res) => {
  if (!claudeCodeGuard(req, res)) return;
  const job = claudeCode.installState(String(req.query.id || ''));
  res.json({ ...job, ...(job.state === 'done' ? { providers: compatStatus(req.user), status: { ...(await claudeCode.status()), path: undefined } } : {}) });
});
app.delete('/api/claude-code/install', (req, res) => {
  if (!claudeCodeGuard(req, res, { write: true })) return;
  res.json(claudeCode.cancelInstall());
});
app.post('/api/claude-code/diagnose', async (req, res) => {
  if (!claudeCodeGuard(req, res, { write: true })) return;
  try { res.json({ ...(await claudeCode.diagnose()), providers: compatStatus(req.user) }); }
  catch (error) { res.status(500).json({ error: 'Le diagnostic a échoué : ' + (error.message || error) }); }
});
app.put('/api/claude-code/fallback', (req, res) => {
  if (!claudeCodeGuard(req, res, { write: true })) return;
  const users = loadUsers();
  const user = users.find((entry) => entry.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'Utilisateur introuvable.' });
  const next = claudeFallback.normalize(req.body);
  if (next.enabled && next.mode === 'custom') {
    const choice = claudeFallback.candidates(compatStatus(user)).find((item) => item.id === next.provider);
    if (!choice) return res.status(400).json({ error: 'Ce fournisseur n’est pas configuré : choisissez-en un autre ou le mode automatique.' });
  }
  user.claudeCode = { ...(user.claudeCode || {}), fallback: next };
  saveUsers(users);
  res.json({ fallback: next, providers: compatStatus(user) });
});
app.put('/api/claude-code/enabled', (req, res) => {
  if (!claudeCodeGuard(req, res, { write: true })) return;
  const users = loadUsers();
  const user = users.find((entry) => entry.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'Utilisateur introuvable.' });
  user.claudeCode = { ...(user.claudeCode || {}), enabled: req.body && req.body.enabled === false ? false : true };
  saveUsers(users);
  res.json({ enabled: claudeCodeEnabled(user), providers: compatStatus(user) });
});
