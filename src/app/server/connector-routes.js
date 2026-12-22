// @ts-check
'use strict';

// Blender, Houdini, Maya and Opale.

const opale = require('../../integrations/opale-connector');
const modelCatalog = require('../../accounts/model-catalog');
const compatProviders = require('../../accounts/compat-providers');

const { APP_DIR, app } = require('./environment');
const { decryptSecret, encryptSecret, loadUsers, saveUsers, userApiKeys } = require('./accounts');
const { openInExternalBrowser } = require('./web-tools');
const { compatBaseUrl, compatKey } = require('./providers');
const { DCC_LABELS, dccLinked, dccReadOnly, dccServers, setDccSettings } = require('./connectors');
const { opaleLinked } = require('./mcp-routes');

// zaalis Glyphes: the IDE shows the Glyphes app and relays it to the Glyphes
// server with the account linked once in the browser (see glyphes-link.js).
require('../../integrations/glyphes-link').register(app, {
  loadUsers, saveUsers, encryptSecret, decryptSecret, userApiKeys, compatProviders, compatKey, compatBaseUrl,
  openExternal: openInExternalBrowser, SUBMODELS: modelCatalog.SUBMODELS,
});
for (const [id, server] of Object.entries(dccServers)) {
  const label = DCC_LABELS[id];
  const failed = (res, error) => res.status(error.status || 500).json({ error: error.message || String(error), code: error.code || `${id}-error` });
  const state = (user, status) => ({ ...status, connected: dccLinked(user, id), readOnly: dccReadOnly(user, id) });
  app.get(`/api/${id}/status`, async (req, res) => {
    try { res.json(state(req.user, await server.status())); } catch (error) { failed(res, error); }
  });
  // Several Houdini or Maya windows can be open: which one the assistant drives.
  if (server.select) {
    app.post(`/api/${id}/session`, async (req, res) => {
      try {
        await server.select(Number(req.body && req.body.pid));
        res.json(state(req.user, await server.status()));
      } catch (error) { failed(res, error); }
    });
  }
  app.post(`/api/${id}/install`, async (req, res) => {
    try {
      // Installing writes into the application's settings: it only happens on
      // an explicit yes from the settings window.
      if (!req.body || req.body.consent !== true) return res.status(400).json({ error: 'Consentement requis.', code: 'consent-required' });
      const status = await server.install();
      res.json(state(setDccSettings(req.user.id, id, { connected: true }), status));
    } catch (error) { failed(res, error); }
  });
  app.post(`/api/${id}/connect`, async (req, res) => {
    try {
      const status = await server.status();
      if (status.state !== 'ready') return res.status(409).json({ error: `${label} n’est pas encore prêt : installez d’abord le pont MCP.`, code: `${id}-not-ready` });
      res.json(state(setDccSettings(req.user.id, id, { connected: true }), status));
    } catch (error) { failed(res, error); }
  });
  app.delete(`/api/${id}/connect`, async (req, res) => {
    try { const user = setDccSettings(req.user.id, id, { connected: false }); res.json(state(user, await server.status())); } catch (error) { failed(res, error); }
  });
  app.post(`/api/${id}/readonly`, async (req, res) => {
    try {
      if (typeof req.body?.readOnly !== 'boolean') return res.status(400).json({ error: 'readOnly booléen requis.' });
      const user = setDccSettings(req.user.id, id, { readOnly: req.body.readOnly });
      res.json(state(user, await server.status()));
    } catch (error) { failed(res, error); }
  });
  app.post(`/api/${id}/open`, async (req, res) => {
    try { await server.open(); res.json({ ok: true }); } catch (error) { failed(res, error); }
  });
}

// ---------------------------------------------------------------------------
// OPALE — the notes application, a separate project (protected)
// ---------------------------------------------------------------------------
// GET    /api/opale/status   is Opale installed / running / linked
// POST   /api/opale/connect  start it if needed and (re)enable the link
// DELETE /api/opale/connect  stop giving the agent access to the vault
// POST   /api/opale/open     bring the Opale window up
function setOpaleConnected(userId, connected) {
  const users = loadUsers();
  const user = users.find((entry) => entry.id === userId);
  if (!user) throw Object.assign(new Error('Utilisateur introuvable.'), { status: 404 });
  user.opale = connected ? { connected: true, connectedAt: new Date().toISOString() } : { connected: false };
  saveUsers(users);
}
const opaleReply = (user, status, extra = {}) => ({ ...status, connected: opaleLinked(user), ...extra });
app.get('/api/opale/status', async (req, res) => {
  try {
    const status = await opale.status(APP_DIR);
    // Linked by default: let the running Opale show who is there.
    if (status.running && opaleLinked(req.user)) opale.greet().catch(() => {});
    res.json(opaleReply(req.user, status));
  } catch (error) { res.status(500).json({ error: error.message || String(error) }); }
});
app.post('/api/opale/connect', async (req, res) => {
  try {
    const inst = await opale.launch(APP_DIR);
    const greeting = await opale.hello(inst);
    const tools = await opale.tools(inst);
    setOpaleConnected(req.user.id, true);
    res.json({ ...(await opale.status(APP_DIR)), connected: true, vault: greeting.vault || inst.vault, tools: tools.map((tool) => tool.name) });
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || String(error) });
  }
});
app.delete('/api/opale/connect', async (req, res) => {
  try {
    setOpaleConnected(req.user.id, false);
    const inst = await opale.running();
    if (inst) await opale.bye(inst);
    res.json({ ...(await opale.status(APP_DIR)), connected: false });
  } catch (error) { res.status(error.status || 500).json({ error: error.message || String(error) }); }
});
app.post('/api/opale/open', async (req, res) => {
  try { await opale.show(APP_DIR); res.json(opaleReply(req.user, await opale.status(APP_DIR))); }
  catch (error) { res.status(error.status || 502).json({ error: error.message || String(error) }); }
});
