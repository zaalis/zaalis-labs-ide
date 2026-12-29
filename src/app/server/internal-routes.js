// @ts-check
'use strict';

// Loopback adapters called by the Rust core.

const path = require('path');
const vertexAi = require('../../accounts/vertex-ai');
const claudeCode = require('../../accounts/claude-code');
const antigravity = require('../../accounts/antigravity-cli');
const claudeFallback = require('../../accounts/claude-fallback');
const chatgptSubscription = require('../../accounts/chatgpt-subscription');
const accountSubscriptions = require('../../accounts/account-subscriptions');
const workspaceContext = require('../../agent/workspace-context');
const { agentAction } = require('../../mac-build/agent-action');
const { describe } = require('../../mac-build/errors');
const { workspaceServiceAction } = require('../../services/workspace-services');

const { DATA_DIR, app, errorJournal } = require('./environment');
const { safeEqual, userApiKeys } = require('./accounts');
const {
  COMPUTER_STOP_SECRET, automationManager, computerRuns, conversationStore, correctionMemory, generalMemory, githubIntegration, laboratory, macBuilds,
  mcpOAuth, pentestStore, pentestTools, skillsStore, taskService, terminalManager, vmManager, workspaceTokens,
} = require('./services');
const { sharedConfigForUser } = require('./shared-config');
const { imageToolAction } = require('./image-generation');
const { BROWSER_TOOL_TOKEN, backgroundWebSearch, browserHost, openInExternalBrowser } = require('./web-tools');
const { chatgptProxyUser, chatgptSession, rememberXaiRateLimits, withAccountToken, withChatgptToken } = require('./account-sessions');
const {
  FALLBACK_SOURCES, antigravityEnabled, claudeCodeEnabled, compatEndpointsFor, compatStatus, subscriptionCatalog, userOnBeta,
  vertexCredentials,
} = require('./providers');
const { DCC_TOKENS, dccServers } = require('./connectors');

app.post('/api/internal/hre-mcp', async (req, res) => {
  const token = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization || '')?.[1];
  const reply = token && !req.isTunnel && await require('../../hre/session').rpc(token, req.body);
  if (!reply) return res.sendStatus(401);
  res.json(reply);
});

// Private loopback bridge used only by the Rust `computer` tool. Tokens are
// random, per-run, memory-only, and never enter MCP or persisted config.
app.post('/api/internal/rust-computer', async (req, res) => {
  const raw = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const entry = computerRuns.get(raw);
  if (!entry || raw.length < 32) return res.status(401).json({ error: 'Jeton computer invalide.' });
  try {
    return res.json(await automationManager.execute(entry.session, req.body || {}));
  } catch (error) {
    return res.status(500).json({ error: error.message || String(error) });
  }
});

// A desktop-only capability, scoped to this user's active agent. It exposes
// project selection without granting arbitrary filesystem or terminal access.
app.post('/api/internal/rust-workspace', async (req, res) => {
  const raw = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const entry = [...workspaceTokens.values()].find(item => safeEqual(raw, item.token));
  const context = entry?.agents.get(String(req.body?.agent_id || ''));
  if (!context) return res.status(401).json({ error: 'Contexte workspace invalide.' });
  try {
    const serviceResult = await workspaceServiceAction(context, req.body, { memory: generalMemory, corrections: correctionMemory, conversations: conversationStore, tasks: taskService, skills: skillsStore, pentest: { tools: pentestTools, store: pentestStore }, githubToken: githubIntegration.token(context.user.id) || undefined });
    if (serviceResult) return res.json(serviceResult);
    if (req.body.action === 'github') return res.json(await githubIntegration.action(context.user.id, context.root, req.body.input || {}));
    if (req.body.action === 'create_artifact') {
      const { createArtifact } = require('../../artifacts/artifact-generator');
      const artifact = createArtifact(context.root, req.body);
      return res.json({ summary: `Fichier ${artifact.format.toUpperCase()} créé : ${artifact.path}`, ...artifact,
        downloadUrl: `/api/artifact?root=${encodeURIComponent(context.root)}&path=${encodeURIComponent(artifact.path)}` });
    }
    const projects = workspaceContext.knownProjects(context.user, context.projectRoot);
    if (req.body.action === 'list') return res.json({ summary: 'Projets connus', projects, root: context.root, terminal: context.terminal });
    if (req.body.action !== 'open') return res.status(400).json({ error: 'Action workspace inconnue.' });
    const root = workspaceContext.selectProject(projects, req.body.project);
    const terminal = req.body.terminal === false ? null : terminalManager.snapshot(terminalManager.create({ userId: context.user.id, cwd: root, profileId: sharedConfigForUser(context.user).terminalProfile, origin: 'user' }));
    context.selected = { root, terminalId: terminal?.id || null };
    return res.json({ summary: 'Projet ouvert : ' + path.basename(root), ...context.selected, nextTurn: 'Le projet et le terminal seront affichés à la fin de cette réponse. Confirme cette ouverture puis termine le tour. Les outils de fichiers de ce tour restent liés à l’ancien dossier.' });
  } catch (error) { return res.status(400).json({ error: error.message }); }
});

// Same per-agent capability as workspace, with a fixed VM-only action surface.
// No activation/UAC, host executable, or arbitrary host path is exposed to AI.
app.post('/api/internal/rust-lab', async (req, res) => {
  const raw = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const entry = [...workspaceTokens.values()].find(item => safeEqual(raw, item.token));
  const context = entry?.agents.get(String(req.body?.agent_id || ''));
  if (!context) return res.status(401).json({ error: 'Contexte laboratoire invalide.' });
  try { res.json(await laboratory.action(context.user.id, req.body || {}, context.projectRoot)); }
  catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/internal/rust-vm', async (req, res) => {
  const raw = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const entry = [...workspaceTokens.values()].find(item => safeEqual(raw, item.token));
  const context = entry?.agents.get(String(req.body?.agent_id || ''));
  if (!context) return res.status(401).json({ error: 'Contexte VM invalide.' });
  try { res.json(await vmManager.action(context.user.id, req.body || {}, terminalManager, context.run?.projectRoot || context.projectRoot)); }
  catch (error) { res.status(400).json({ error: error.message }); }
});

// The `mac_build` tool: the project of the run, on the Mac of its user.
app.post('/api/internal/rust-mac-build', async (req, res) => {
  const raw = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const entry = [...workspaceTokens.values()].find(item => safeEqual(raw, item.token));
  const context = entry?.agents.get(String(req.body?.agent_id || ''));
  if (!context) return res.status(401).json({ error: 'Contexte Mac invalide.' });
  try { res.json(await agentAction(macBuilds.user(context.user.id), context.run?.projectRoot || context.projectRoot, req.body || {})); }
  catch (error) { const { message, fix } = describe(error); res.status(400).json({ error: [message, fix].filter(Boolean).join(' ') }); }
});

// The `image_generate` tool: a picture from the user's xAI account or key.
app.post('/api/internal/rust-image', async (req, res) => {
  const raw = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const entry = [...workspaceTokens.values()].find(item => safeEqual(raw, item.token));
  const context = entry?.agents.get(String(req.body?.agent_id || ''));
  if (!context) return res.status(401).json({ error: 'Contexte image invalide.' });
  try { res.json(await imageToolAction(context.user, req.body || {})); }
  catch (error) { res.status(400).json({ error: error.message }); }
});

// The MCP servers of Blender, Maya and Houdini, served by this process for the
// Rust core only: the agent's `mcp` calls arrive here and are relayed to the
// bridge inside the application. Tokens are random, per launch, memory-only;
// the token also says whether the run is read-only.
app.post(['blender', 'maya', 'houdini'].map((id) => `/api/internal/${id}-mcp`), async (req, res) => {
  const id = /\/api\/internal\/(\w+)-mcp/.exec(req.path)[1];
  const raw = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const readOnly = !!raw && safeEqual(raw, DCC_TOKENS[id].readOnly);
  if (!readOnly && (!raw || !safeEqual(raw, DCC_TOKENS[id].full))) return res.status(401).json({ error: 'Jeton invalide.' });
  // The agent was stopped: what it asked and has not begun is dropped.
  const gone = new AbortController();
  res.once('close', () => { if (!res.writableEnded) gone.abort(); });
  try {
    // A notification has no reply; an empty JSON object keeps strict clients happy.
    res.json((await dccServers[id].handleRpc(req.body, { readOnly, signal: gone.signal })) || {});
  } catch (error) {
    res.status(500).json({ jsonrpc: '2.0', id: (req.body && req.body.id) || null, error: { code: -32603, message: error.message || String(error) } });
  }
});

// Private loopback bridge used only by the Rust `browser` tool: the agent's
// web actions happen in the integrated browser, visible to the user.
app.post('/api/internal/rust-browser', async (req, res) => {
  const raw = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!raw || !safeEqual(raw, BROWSER_TOOL_TOKEN)) return res.status(401).json({ error: 'Jeton browser invalide.' });
  const body = req.body || {};
  const action = String(body.action || '');
  try {
    if (action === 'open_external') {
      const ok = openInExternalBrowser(body.url);
      return res.json({ summary: ok ? 'Ouvert dans le navigateur externe' : 'URL refusée', result: ok ? `Ouvert dans le navigateur par défaut : ${body.url}` : 'Seules les URL http(s) sont acceptées.' });
    }
    // A search runs in the background: the IDE keeps its current view and the
    // agent gets the three most relevant pages, shown to the user as links
    // that open in the integrated browser on click.
    if (action === 'search') {
      const outcome = await backgroundWebSearch(body.query);
      if (!outcome.ok) return res.status(outcome.status).json({ error: outcome.error });
      return res.json(outcome.body);
    }
    if (!browserHost.available()) {
      const message = 'Le navigateur intégré n’est pas disponible : il fonctionne uniquement dans l’application zaalis IDE.';
      errorJournal.record({ source: 'browser', code: 'browser_unavailable', message, context: { action } });
      return res.status(503).json({ error: message });
    }
    const args = { ...body };
    delete args.action;
    const result = await browserHost.agentTool(action, args);
    // A screenshot travels as an image the agent runtime shows to the model.
    if (result && typeof result === 'object' && result.image) {
      return res.json({ summary: 'browser screenshot', result: String(result.text || ''), images: [{ mime: 'image/jpeg', data: String(result.image) }] });
    }
    return res.json({ summary: `browser ${action}`, result: String(result == null ? '' : result).slice(0, 12000) });
  } catch (error) {
    const message = `Le navigateur intégré n’a pas pu terminer l’action « ${action || 'inconnue'} ». Réessayez ; si le problème persiste, consultez le journal des erreurs.`;
    errorJournal.record({ source: 'browser', code: 'browser_action_failed', message, detail: error && (error.stack || error.message) || String(error), context: { action } });
    return res.status(500).json({ error: message });
  }
});

// Private loopback adapter used only by the Rust core: it presents the user's
// ChatGPT subscription as one more OpenAI-compatible endpoint. The core sends
// chat-completions with a per-launch key; the OAuth tokens never leave this
// process and are renewed here.
const cyberObservations = new Map();
app.post(['/api/internal/chatgpt/v1/chat/completions', '/api/internal/openai/v1/chat/completions'], async (req, res) => {
  const refuse = (status, message) => res.status(status).json({ error: { message } });
  const user = chatgptProxyUser(req);
  if (!user) return refuse(401, 'Jeton ChatGPT interne invalide.');
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  const observation = { requested: user.cyberProgram || 'standard', applied: null, model: String(req.body?.model || ''), status: 'starting', at: new Date().toISOString() };
  cyberObservations.set(user.id, observation);
  try {
    const apiKey = req.path.includes('/internal/openai/');
    const publicApi = apiKey || chatgptSession(user)?.transport === 'public';
    const cyber = user.cyberProgram || 'standard';
    const request = chatgptSubscription.toResponsesRequest(req.body, { cacheScope: user.id, publicApi, subscription: !apiKey, cyber });
    const options = { signal: controller.signal, publicApi };
    const key = apiKey ? userApiKeys(user).openai : '';
    if (apiKey && !key) throw Object.assign(Error('Clé API OpenAI absente.'), { status: 401 });
    const upstream = apiKey ? await chatgptSubscription.openResponseStream(key, request, options)
      : await withChatgptToken(user.id, token => chatgptSubscription.openResponseStream(token, request, options));
    observation.status = 'streaming';
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    const reader = chatgptSubscription.createSseReader();
    const translator = chatgptSubscription.createChunkTranslator(request.model);
    const write = (payloads) => { for (const payload of payloads) res.write(`data: ${JSON.stringify(payload)}\n\n`); };
    const consume = events => {
      for (const event of events) {
        if (event.response?.access_programs?.cyber) observation.applied = event.response.access_programs.cyber;
        if (event.type === 'response.completed') observation.status = 'completed';
        if (['response.failed', 'error', 'response.incomplete'].includes(event.type)) observation.status = 'failed';
        write(translator.push(event));
      }
    };
    for await (const chunk of upstream.body) consume(reader.push(chunk));
    consume(reader.finish());
    write(translator.finish());
    if (observation.status === 'streaming') observation.status = 'interrupted';
    res.write('data: [DONE]\n\n');
    return res.end();
  } catch (error) {
    observation.status = controller.signal.aborted ? 'interrupted' : 'failed';
    if (controller.signal.aborted) return res.end();
    const message = error.message || String(error);
    if (!res.headersSent) return refuse(error.status || 502, message);
    try { res.write(`data: ${JSON.stringify({ error: { message } })}\n\n`); } catch { /* the client has disconnected */ }
    return res.end();
  }
});

// Private loopback adapter for Vertex AI (beta channel): the Rust core speaks
// chat-completions with a per-launch key; this adds the Google access token
// and relays Vertex AI's OpenAI-compatible stream unchanged.
app.post('/api/internal/vertex/v1/chat/completions', async (req, res) => {
  const refuse = (status, message, code, detail = '') => {
    errorJournal.record({ source: 'vertex-ai', code, message, detail, userId: user && user.id });
    return res.status(status).json({ error: { message } });
  };
  const user = chatgptProxyUser(req);
  if (!user) return res.status(401).json({ error: { message: 'Jeton Vertex interne invalide.' } });
  if (!userOnBeta(user)) return refuse(403, 'Vertex AI est disponible uniquement sur le canal Bêta.', 'not_beta');
  const resolved = vertexCredentials(user);
  if (!resolved) return refuse(400, 'Vertex AI n’est pas configuré : ajoutez des identifiants Google Cloud et un projet dans Paramètres › API.', 'not_configured');
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  try {
    const token = await vertexAi.accessToken(resolved.credentials);
    const body = { ...(req.body || {}) };
    // Vertex AI names Gemini models "google/<id>".
    if (body.model && !String(body.model).includes('/')) body.model = `google/${body.model}`;
    const upstream = await fetch(`${vertexAi.endpointBase(resolved.project, resolved.location)}/chat/completions`, {
      method: 'POST', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-goog-user-project': resolved.project },
      body: JSON.stringify(body),
    });
    if (!upstream.ok) {
      const detail = (await upstream.text().catch(() => '')).slice(0, 1500);
      return refuse(upstream.status, vertexAi.upstreamMessage(upstream.status, detail), `upstream_${upstream.status}`, detail);
    }
    res.status(200);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    for await (const chunk of /** @type {any} */ (upstream.body)) res.write(chunk);
    return res.end();
  } catch (error) {
    if (controller.signal.aborted) return res.end();
    if (res.headersSent) { try { res.write(`data: ${JSON.stringify({ error: { message: 'Flux Vertex AI interrompu.' } })}\n\n`); } catch { /* the client has disconnected */ } return res.end(); }
    return refuse(error.status || 502, error.status ? error.message : 'Vertex AI est injoignable. Vérifiez la connexion Internet.', error.code || 'unreachable', error.stack || error.message);
  }
});

// Private loopback adapter for the Claude subscription (beta channel): the Rust
// core speaks chat-completions; the official Claude Code program answers.
claudeCode.configure({ file: path.join(DATA_DIR, 'claude-code-state.json') });
antigravity.configure({ file: path.join(DATA_DIR, 'antigravity-state.json') });
async function claudeFallbackResponse(user, body, res, signal, error, sourceId = 'claude-code') {
  const source = FALLBACK_SOURCES[sourceId];
  const setting = claudeFallback.normalize(user[source.key] && user[source.key].fallback);
  if (!setting.enabled) return false;
  const providers = compatStatus(user);
  const chatgpt = providers.find(item => item.id === 'chatgpt' && item.configured);
  if (chatgpt) {
    const rows = await subscriptionCatalog(user, chatgpt);
    chatgpt.models = rows.map(row => row.slug);
    if (setting.provider === chatgpt.id && !chatgpt.models.includes(setting.model)) setting.model = '';
  }
  const target = claudeFallback.pickFallback(providers, setting, sourceId);
  const endpoint = target && compatEndpointsFor(user).find((entry) => entry.id === target.id);
  if (!endpoint) return false;
  const streaming = body.stream !== false;
  const upstream = await fetch(`${String(endpoint.base_url).replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json', ...(endpoint.key ? { Authorization: `Bearer ${endpoint.key}` } : {}) },
    body: JSON.stringify({ ...body, reasoning_effort: undefined, model: target.model, stream: streaming }),
  });
  if (!upstream.ok) { try { await upstream.body.cancel(); } catch { /* unavailable: the previous state is kept */ } return false; }
  source.adapter().noteFallback({ at: Date.now(), label: target.label, model: target.model, kind: target.kind, reason: error.code });
  const notice = `↪ Limite ${source.label} atteinte : réponse de ${target.label} (${target.model}).\n\n`;
  if (!streaming) {
    const data = await upstream.json();
    const message = data && data.choices && data.choices[0] && data.choices[0].message;
    if (message) message.content = notice + (message.content || '');
    res.json(data);
    return true;
  }
  if (!res.headersSent) {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
  }
  res.write(`data: ${JSON.stringify({ id: `chatcmpl-fb${Date.now().toString(36)}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: target.model, choices: [{ index: 0, delta: { role: 'assistant', content: notice }, finish_reason: null }] })}\n\n`);
  for await (const piece of /** @type {any} */ (upstream.body)) res.write(piece);
  res.end();
  return true;
}

app.post(['/api/internal/claude-code/v1/chat/completions', '/api/internal/antigravity/v1/chat/completions'], async (req, res) => {
  const isAntigravity = req.path.includes('/antigravity/');
  const adapter = isAntigravity ? antigravity : claudeCode;
  const label = isAntigravity ? 'Gemini' : 'Claude';
  const refuse = (status, message, code, detail = '') => {
    if (status !== 499) errorJournal.record({ source: isAntigravity ? 'antigravity' : 'claude-code', code, message, detail, userId: user && user.id });
    return res.status(status).json({ error: { message } });
  };
  const user = chatgptProxyUser(req);
  if (!user) return res.status(401).json({ error: { message: 'Jeton Claude interne invalide.' } });
  if (!userOnBeta(user)) return refuse(403, `L’abonnement ${label} est disponible uniquement sur le canal Bêta.`, 'not_beta');
  if (!(isAntigravity ? antigravityEnabled(user) : claudeCodeEnabled(user))) return refuse(403, `L’abonnement ${label} est désactivé dans Paramètres › Clés et abonnements.`, 'disabled');
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  const body = req.body || {};
  let started = false, sentOutput = false;
  try {
    if (body.stream === false) return res.json(await adapter.collect(body, { signal: controller.signal }));
    for await (const part of adapter.streamCompletion(body, { signal: controller.signal })) {
      const delta = part.choices && part.choices[0] && part.choices[0].delta;
      if (delta && (delta.content || delta.tool_calls || delta.reasoning_content)) sentOutput = true;
      if (!started) {
        started = true;
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
      }
      res.write(`data: ${JSON.stringify(part)}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    return res.end();
  } catch (error) {
    if (controller.signal.aborted) return res.end();
    // Opt-in only: when the limit is reached before anything was answered, another model takes over.
    if (!sentOutput && claudeFallback.shouldFallback(error)) {
      try { if (await claudeFallbackResponse(user, body, res, controller.signal, error, isAntigravity ? 'antigravity' : 'claude-code')) return; } catch (switchError) { /* keep the original explanation */ }
    }
    const message = error.status ? error.message : `${label} a rencontré une erreur inattendue.`;
    if (res.headersSent) { try { res.write(`data: ${JSON.stringify({ error: { message } })}\n\n`); } catch { /* the client has disconnected */ } return res.end(); }
    return refuse(error.status || 502, message, error.code || 'failed', error.stack || String(error));
  }
});

app.post('/api/internal/subscription/:provider/v1/chat/completions', async (req, res) => {
  const provider = req.params.provider;
  if (!['xai-sub', 'minimax-sub'].includes(provider)) return res.status(404).json({ error: { message: 'Abonnement inconnu.' } });
  const user = chatgptProxyUser(req);
  if (!user) return res.status(401).json({ error: { message: 'Jeton interne invalide.' } });
  const kind = provider === 'xai-sub' ? 'xai' : 'minimax';
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  try {
    const upstream = await withAccountToken(user.id, kind, (token) =>
      accountSubscriptions.openStream(kind, token, req.body, { signal: controller.signal }));
    if (kind === 'xai') {
      const limits = accountSubscriptions.xaiRateLimits(upstream.headers);
      if (limits) rememberXaiRateLimits(user.id, limits);
    }
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    const reader = accountSubscriptions.createSseReader();
    const translator = kind === 'xai'
      ? accountSubscriptions.createChunkTranslator(String(req.body?.model || ''), { aliases: upstream.zaalisToolAliases })
      : accountSubscriptions.miniMaxTranslator(String(req.body?.model || ''));
    const write = (payloads) => { for (const payload of payloads) res.write(`data: ${JSON.stringify(payload)}\n\n`); };
    for await (const chunk of upstream.body) for (const event of reader.push(chunk)) write(translator.push(event));
    for (const event of reader.finish()) write(translator.push(event));
    write(translator.finish());
    res.write('data: [DONE]\n\n');
    return res.end();
  } catch (error) {
    if (controller.signal.aborted) return res.end();
    const message = error.message || String(error);
    if (!res.headersSent) return res.status(error.status || 502).json({ error: { message } });
    try { res.write(`data: ${JSON.stringify({ error: { message } })}\n\n`); } catch { /* the client has disconnected */ }
    return res.end();
  }
});

// Bouton « Arrêter le travail » de l'overlay de contrôle du bureau. L'overlay
// est un processus séparé, sans cookie de session : il s'authentifie avec le
// secret tiré au lancement (COMPUTER_STOP_SECRET), partagé uniquement avec lui.
// La seule chose que ce jeton permet est d'arrêter la tâche en cours, donc
// l'exposer avant le garde d'authentification n'élargit aucune surface.
app.post('/api/automation/stop-bridge', async (req, res) => {
  const header = String(req.headers['x-zaalis-computer'] || '');
  if (!COMPUTER_STOP_SECRET || !header || !safeEqual(header, COMPUTER_STOP_SECRET)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  try { return res.json(await automationManager.stop()); }
  catch (error) { return res.status(500).json({ error: error.message || String(error) }); }
});

// The browser comes back here after an MCP sign-in. It carries no session
// cookie (the user's own browser opened the page): the one-time `state`,
// unguessable and bound to the user who started the flow, is the proof.
app.get('/api/mcp-oauth/callback', async (req, res) => {
  if (req.isTunnel) return res.status(403).send('Forbidden');
  const page = (title, text, ok) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui,sans-serif;background:#111;color:#eee;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;max-width:460px"><div style="font-size:42px">${ok ? '✓' : '!'}</div><h2>${title}</h2><p style="color:#aaa">${text}</p></div></body>`;
  const clean = (value) => String(value || '').replace(/[<>&"]/g, '').slice(0, 300);
  try {
    await mcpOAuth.finish(String(req.query.state || ''), String(req.query.code || ''), req.query.error ? clean(req.query.error_description || req.query.error) : '');
    res.send(page('Serveur MCP connecté', 'Vous pouvez fermer cet onglet et revenir dans Zaalis.', true));
  } catch (error) {
    res.status(400).send(page('Connexion impossible', clean(error.message), false));
  }
});

module.exports = {
  cyberObservations,
};
