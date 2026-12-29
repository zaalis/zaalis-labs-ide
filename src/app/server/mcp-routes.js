// @ts-check
'use strict';

// MCP servers.

const crypto = require('crypto');
const mcpRegistry = require('../../agent/mcp-registry');
const opale = require('../../integrations/opale-connector');
const { splitArgs: splitCommandArgs } = require('../../agent/commands-store');
const mcpDirectory = require('../../agent/mcp-directory');

const { PORT, app } = require('./environment');
const { decryptSecret, encryptSecret, loadUsers, saveUsers } = require('./accounts');
const { MCP_OAUTH_REDIRECT, mcpOAuth } = require('./services');
const { openInExternalBrowser } = require('./web-tools');
const { DCC_TOKENS, dccLinked, dccReadOnly, dccServers } = require('./connectors');

// MCP configuration: personal servers, plus Opale when it is present (below).
// A personal server is either an HTTP endpoint (optional bearer token) or a
// local program (stdio) with its arguments and environment. The token and the
// environment values are secrets: encrypted at rest, never sent back to a client.
// (Blender is built in now: the entries its old preset created are left out.)
const storedMcpServers = (user) => ((user && user.mcpServers) || []).filter((server) => server && typeof server === 'object' && !mcpRegistry.isBlenderPreset(server));
function publicMcpServers(user) {
  return storedMcpServers(user).map((stored) => {
    const { token, env, oauth, ...server } = stored;
    if (mcpRegistry.transportOf(stored) !== 'stdio') return { ...server, transport: 'http', tokenConfigured: !!token, oauthConnected: !!oauth };
    const names = Object.keys(env || {});
    return { ...server, transport: 'stdio', env: Object.fromEntries(names.map((name) => [name, ''])), envConfigured: names };
  });
}
// The same entry with its secrets in clear, as a connection needs it.
function runnableMcpServer(stored) {
  if (mcpRegistry.transportOf(stored) !== 'stdio') return { ...stored, token: stored.token ? decryptSecret(stored.token) : '' };
  const env = {};
  for (const [name, value] of Object.entries(stored.env || {})) { const plain = value ? decryptSecret(value) : ''; if (plain) env[name] = plain; }
  return { ...stored, env };
}
function rustMcpServersFor(user) { return storedMcpServers(user).filter((server) => server.enabled).map(runnableMcpServer); }
// The same, with a fresh OAuth access token for the servers signed in through
// the browser (a pasted Bearer token wins: the user chose it explicitly).
async function withOAuthToken(user, server) {
  const { oauth, ...clean } = server;
  if (!oauth || clean.token || mcpRegistry.transportOf(server) === 'stdio') return clean;
  const token = await mcpOAuth.accessToken(user.id, server).catch(() => '');
  return token ? { ...clean, token } : clean;
}
async function runnableMcpServersFor(user) { return Promise.all(rustMcpServersFor(user).map((server) => withOAuthToken(user, server))); }
// What is written to users.json for one submitted server. A secret left blank
// keeps the value already stored under the same server id.
function storeMcpServer(input, previous) {
  const server = /** @type {any} */ (mcpRegistry.normaliseServer(input));
  if (!server) throw new Error('Serveur MCP invalide : indiquez une URL (HTTPS, ou HTTP en local) ou une commande locale.');
  const before = previous.get(server.id);
  if (server.transport === 'stdio') {
    const kept = before && mcpRegistry.transportOf(before) === 'stdio' ? before.env || {} : {};
    const env = {};
    for (const [name, value] of Object.entries(server.env)) { const secret = value ? encryptSecret(value) : kept[name] || ''; if (secret) env[name] = secret; }
    return { ...server, env };
  }
  const token = String((input && input.token) || '') || (before && before.token && decryptSecret(before.token)) || '';
  // An OAuth sign-in stays valid while the address does not change.
  const oauth = before && before.oauth && before.endpoint === server.endpoint ? { oauth: before.oauth } : {};
  return { ...server, token: token ? encryptSecret(token) : '', ...oauth };
}

// What each personal server announces (its tools and instructions), remembered
// so a run does not pay a connection before it starts: a stale answer is served
// while it is refreshed, a silent server is only retried after a short pause.
const MCP_DESCRIBE_TTL_MS = 5 * 60_000;
const MCP_DESCRIBE_RETRY_MS = 30_000;
// How long a run waits for a server it does not know yet. A local program may
// first be downloaded (npx, uvx): that goes on in the background, and the next
// message has it.
const MCP_DESCRIBE_TIMEOUT_MS = 8_000;
const MCP_FIRST_START_MS = 120_000;
const mcpDescriptions = new Map();
function mcpDescriptionKey(server) {
  return crypto.createHash('sha256').update(JSON.stringify([server.id, mcpRegistry.transportOf(server), server.endpoint, server.token, server.command, server.args, server.env])).digest('hex');
}
function rememberMcpDescription(server, info) {
  if (mcpDescriptions.size > 128) mcpDescriptions.clear();
  mcpDescriptions.set(mcpDescriptionKey(server), { at: Date.now(), info, pending: null });
}
function refreshMcpDescription(server) {
  const key = mcpDescriptionKey(server);
  const entry = mcpDescriptions.get(key) || { at: 0, info: null, pending: null };
  if (entry.pending) return entry.pending;
  if (mcpDescriptions.size > 128) mcpDescriptions.clear();
  mcpDescriptions.set(key, entry);
  entry.pending = mcpRegistry.describe(server, { timeoutMs: mcpRegistry.transportOf(server) === 'stdio' ? MCP_FIRST_START_MS : MCP_DESCRIBE_TIMEOUT_MS })
    .then((info) => { entry.info = info; }, () => {})
    .finally(() => { entry.at = Date.now(); entry.pending = null; });
  return entry.pending;
}
async function mcpDescription(server) {
  const entry = mcpDescriptions.get(mcpDescriptionKey(server));
  const age = entry ? Date.now() - entry.at : Infinity;
  if (!entry || (!entry.info && (entry.pending || age > MCP_DESCRIBE_RETRY_MS))) {
    let timer;
    await Promise.race([refreshMcpDescription(server), new Promise((resolve) => { timer = setTimeout(resolve, MCP_DESCRIBE_TIMEOUT_MS); })]);
    clearTimeout(timer);
  } else if (entry.info && age > MCP_DESCRIBE_TTL_MS) refreshMcpDescription(server);
  const known = mcpDescriptions.get(mcpDescriptionKey(server));
  return (known && known.info) || null;
}
// A personal server with the Skill that tells the model it exists.
async function withMcpSkill(server) {
  const info = await mcpDescription(server).catch(() => null);
  const skill = info && mcpRegistry.buildSkill(server, info);
  return skill ? { ...server, skill } : server;
}
// Opale is a separate application, linked by default: when it is present and
// running, the agent gets its vault unless the user switched the link off.
const opaleLinked = (user) => !(user && user.opale && user.opale.connected === false);
const opaleReadOnly = (user) => !!(user && user.opale && user.opale.readOnly === true);

// Servers handed to the agent runtime for one run. Opale is resolved live from
// its instance file: neither its port nor its token is stored here, so the
// link survives Opale restarting on another port.
async function agentMcpServersFor(user) {
  let servers = await Promise.all((await runnableMcpServersFor(user)).map(withMcpSkill));
  const builtIn = await Promise.all([
    opaleLinked(user) ? opale.mcpServer({ readOnly: opaleReadOnly(user) }).catch(() => null) : null,
    ...Object.keys(dccServers).map((id) => {
      if (!dccLinked(user, id)) return null;
      const readOnly = dccReadOnly(user, id);
      return dccServers[id].mcpServer({ endpoint: `http://127.0.0.1:${PORT}/api/internal/${id}-mcp`, token: DCC_TOKENS[id][readOnly ? 'readOnly' : 'full'], readOnly }).catch(() => null);
    }),
  ]);
  for (const entry of builtIn) if (entry) servers = [...servers.filter((server) => server.id !== entry.id), entry];
  return servers;
}
app.get('/api/mcp', (req, res) => res.json({ servers: publicMcpServers(req.user) }));
// POST /api/mcp/test { server } -> what that server answers right now. The
// form is tested as typed, before it is saved.
app.post('/api/mcp/test', async (req, res) => {
  const started = Date.now();
  try {
    const previous = new Map(storedMcpServers(req.user).map((server) => [server.id, server]));
    const server = await withOAuthToken(req.user, runnableMcpServer(storeMcpServer(req.body && req.body.server, previous)));
    const [info, target] = await Promise.all([mcpRegistry.describe(server, { timeoutMs: mcpRegistry.transportOf(server) === 'stdio' ? MCP_FIRST_START_MS : 20_000 }), mcpRegistry.probe(server)]);
    rememberMcpDescription(server, info);
    const tools = info.tools.filter((tool) => tool && typeof tool.name === 'string').map((tool) => ({ name: tool.name.slice(0, 128), allowed: mcpRegistry.allowed(server, tool.name) }));
    res.json({
      ok: true, transport: mcpRegistry.transportOf(server), count: tools.length, tools: tools.slice(0, 200),
      serverName: String((info.serverInfo && info.serverInfo.name) || '').slice(0, 120), serverVersion: String((info.serverInfo && info.serverInfo.version) || '').slice(0, 40),
      executable: info.executable, target, ms: Date.now() - started,
    });
  } catch (error) {
    res.json({ ok: false, authRequired: !!(error && error.authRequired), error: String((error && error.message) || error).slice(0, 400), ms: Date.now() - started });
  }
});
// MCP sign-in (OAuth). The server entry must be saved first: the tokens are
// stored with it.
const mcpDesktopOnly = (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) { res.status(403).json({ error: 'Action réservée au desktop.' }); return true; }
  return false;
};
app.post('/api/mcp/oauth/start', async (req, res) => {
  if (mcpDesktopOnly(req, res)) return;
  try {
    const stored = storedMcpServers(req.user).find((server) => server.id === String(req.body?.id || ''));
    if (!stored) throw Object.assign(new Error('Enregistrez ce serveur MCP avant de vous connecter.'), { status: 404 });
    if (mcpRegistry.transportOf(stored) === 'stdio') throw Object.assign(new Error('Un programme local n’utilise pas OAuth.'), { status: 400 });
    const flow = await mcpOAuth.start(req.user.id, stored, { redirectUri: MCP_OAUTH_REDIRECT });
    const opened = req.body?.open === false ? false : openInExternalBrowser(flow.url);
    res.json({ state: flow.state, url: flow.url, opened });
  } catch (error) { res.status(error.status || 400).json({ error: error.message }); }
});
app.get('/api/mcp/oauth/status', (req, res) => res.json(mcpOAuth.status(req.user.id, String(req.query.state || ''))));
app.delete('/api/mcp/oauth/:id', async (req, res) => {
  if (mcpDesktopOnly(req, res)) return;
  try { await mcpOAuth.persist(req.user.id, String(req.params.id), null); res.json({ servers: publicMcpServers(loadUsers().find((u) => u.id === req.user.id)) }); }
  catch (error) { res.status(error.status || 400).json({ error: error.message }); }
});
// Directory: well-known servers and the official registry, ready to add.
app.get('/api/mcp/directory', async (req, res) => {
  try { res.json(await mcpDirectory.search(String(req.query.q || ''), { limit: Math.min(50, Number(req.query.limit) || 30) })); }
  catch (error) { res.status(502).json({ error: error.message }); }
});
// Resources and prompts of the enabled servers (or of one of them).
async function mcpServerFor(req, id) {
  const server = (await runnableMcpServersFor(req.user)).find((entry) => entry.id === String(id || ''));
  if (!server) throw Object.assign(new Error('Serveur MCP introuvable ou désactivé.'), { status: 404 });
  return server;
}
app.get('/api/mcp/context', async (req, res) => {
  try {
    const servers = (await runnableMcpServersFor(req.user)).filter((server) => !req.query.id || server.id === String(req.query.id));
    const results = await Promise.all(servers.map(async (server) => {
      try {
        const info = await mcpRegistry.context(server, { timeoutMs: 12_000 });
        return { id: server.id, name: server.name, ok: true, resources: info.resources.map((r) => ({ uri: String(r.uri || ''), name: String(r.name || r.title || r.uri || '').slice(0, 160), description: String(r.description || '').slice(0, 300), mimeType: r.mimeType || '' })),
          templates: info.templates.map((t) => ({ uriTemplate: String(t.uriTemplate || ''), name: String(t.name || '').slice(0, 160), description: String(t.description || '').slice(0, 300) })),
          prompts: info.prompts.map((p) => ({ name: String(p.name || ''), description: String(p.description || '').slice(0, 300), arguments: (p.arguments || []).map((a) => ({ name: String(a.name || ''), description: String(a.description || '').slice(0, 200), required: !!a.required })) })) };
      } catch (error) { return { id: server.id, name: server.name, ok: false, authRequired: !!error.authRequired, error: String(error.message || error).slice(0, 300), resources: [], templates: [], prompts: [] }; }
    }));
    res.json({ servers: results });
  } catch (error) { res.status(error.status || 500).json({ error: error.message }); }
});
app.post('/api/mcp/resource', async (req, res) => {
  try {
    const result = await mcpRegistry.readResource(await mcpServerFor(req, req.body?.id), String(req.body?.uri || ''), { timeoutMs: 20_000 });
    const contents = (result.contents || []).slice(0, 20).map((item) => ({ uri: item.uri, mimeType: item.mimeType || '', text: typeof item.text === 'string' ? item.text.slice(0, 200_000) : '', binary: !!item.blob }));
    res.json({ contents });
  } catch (error) { res.status(error.status || 400).json({ error: error.message }); }
});
// A prompt is resolved to text: the client sends it as a chat message.
async function resolveMcpPrompt(req, serverId, name, rawArgs) {
  const server = await mcpServerFor(req, serverId);
  let args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : null;
  if (!args) {
    // `/mcp__srv__prompt a b`: positional values fill the declared arguments.
    const info = await mcpRegistry.context(server, { timeoutMs: 12_000 });
    const prompt = info.prompts.find((entry) => entry.name === name);
    if (!prompt) throw Object.assign(new Error(`Prompt MCP introuvable : ${name}`), { status: 404 });
    const declared = (prompt.arguments || []).map((arg) => String(arg.name || '')).filter(Boolean);
    const text = String(rawArgs || '').trim();
    const words = splitCommandArgs(text);
    args = {};
    if (declared.length === 1) args[declared[0]] = text;
    else declared.forEach((key, index) => { if (words[index] !== undefined) args[key] = index === declared.length - 1 ? words.slice(index).join(' ') : words[index]; });
    const missing = (prompt.arguments || []).filter((arg) => arg.required && !args[arg.name]).map((arg) => arg.name);
    if (missing.length) throw Object.assign(new Error(`Arguments requis pour /mcp__${serverId}__${name} : ${missing.join(', ')}`), { status: 400 });
  }
  const result = await mcpRegistry.getPrompt(server, name, args, { timeoutMs: 20_000 });
  const text = mcpRegistry.promptText(result);
  if (!text) throw Object.assign(new Error('Ce prompt MCP ne contient aucun texte.'), { status: 502 });
  return text;
}
app.post('/api/mcp/prompt', async (req, res) => {
  try { res.json({ text: await resolveMcpPrompt(req, String(req.body?.id || ''), String(req.body?.name || ''), req.body?.arguments ?? req.body?.args) }); }
  catch (error) { res.status(error.status || 400).json({ error: error.message }); }
});
app.put('/api/mcp', (req, res) => {
  try {
    const incoming = Array.isArray(req.body && req.body.servers) ? req.body.servers : null;
    if (!incoming) return res.status(400).json({ error: 'Liste MCP invalide.' });
    const users = loadUsers(), i = users.findIndex((u) => u.id === req.user.id);
    const previous = new Map(storedMcpServers(users[i]).map((server) => [server.id, server]));
    const servers = incoming.slice(0, 32).map((server) => storeMcpServer(server, previous));
    if (new Set(servers.map((server) => server.id)).size !== servers.length) throw new Error('Deux serveurs MCP portent le même identifiant.');
    users[i].mcpServers = servers;
    saveUsers(users);
    // Learn what the enabled servers offer now, not during the next message.
    runnableMcpServersFor(users[i]).then((list) => { for (const server of list) refreshMcpDescription(server); }, () => {});
    res.json({ servers: publicMcpServers(users[i]) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

module.exports = {
  agentMcpServersFor, opaleLinked, opaleReadOnly, resolveMcpPrompt,
};
