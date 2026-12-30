// @ts-check
'use strict';

// Chat and agent turns.

const path = require('path');
const crypto = require('crypto');
const modelCatalog = require('../../accounts/model-catalog');
const workspaceContext = require('../../agent/workspace-context');
const { bindingCapabilities } = require('../../accounts/model-capabilities');

const { DATA_DIR, PORT, app, errorJournal } = require('./environment');
const science = require('../../hre/session');
const { userApiKeys } = require('./accounts');
const {
  automationManager, commandsStore, computerRuns, continuation, conversationEvents, conversationStore, fileCheckpoints,
  generalMemory, githubIntegration, rustAgentBridge, skillsStore, terminalManager, workspaceTokens,
} = require('./services');
const { sharedConfigForUser } = require('./shared-config');
const { compatEndpointsFor, providerBinding } = require('./providers');
const { extraDirsPrompt } = require('./skills-routes');
const { agentMcpServersFor, resolveMcpPrompt } = require('./mcp-routes');
const { generateGrokImage, isGrokImageRequest } = require('./image-generation');
const gguf = require('./gguf-engine'); // read live: the port is chosen at each start
const { browserToolConfig, mirrorWebTools, stableComputerConfig, stableWorkspaceConfig } = require('./agent-tools');
const { capabilitiesForUser, validEffort } = require('./rust-core-routes');

app.get('/api/automation/status', (req, res) => res.json(automationManager.snapshot()));
app.post('/api/automation/stop', async (req, res) => res.json(await automationManager.stop()));
app.post('/api/agent-runs/:id/cancel', async (req, res) => {
  try {
    res.json(await rustAgentBridge.cancel(req.user.id, req.params.id));
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message || String(error) });
  }
});
// A team is checked before any model is called: a malformed one would fail
// half-way through a long task, after tokens and time were already spent.
const MAX_TEAM_MEMBERS = 12;
function validateAgentTeam(team) {
  const bad = message => Object.assign(new Error(message), { status: 400 });
  if (!team.length) throw bad('L’équipe est vide.');
  if (team.length > MAX_TEAM_MEMBERS) throw bad(`Une équipe compte au plus ${MAX_TEAM_MEMBERS} membres.`);
  const names = new Set();
  for (const member of team) {
    const name = String(member?.role?.name || '');
    if (!name) throw bad('Un membre de l’équipe n’a pas de nom de rôle.');
    if (names.has(name)) throw bad(`Deux membres portent le même nom (${name}).`);
    names.add(name);
    if (!member.model?.provider || !member.model?.model) throw bad(`Le membre « ${member.role.label || name} » n’a pas de fournisseur ou de modèle sélectionné.`);
  }
}

async function rustAgentHttp(req, res, next) {
  const status = rustAgentBridge.status();
  if (!status.enabled) return res.status(503).json({ error: 'Core Rust desactive.' });
  if (!status.available) {
    return res.status(503).json({ error: 'Binaire zaalis-agentd introuvable.' });
  }
  let streamOpen = false;
  const wantsStream = req.body && req.body.stream === true || /\bapplication\/x-ndjson\b/i.test(String(req.headers.accept || ''));
  const openStream = (statusCode = 200) => {
    if (streamOpen) return;
    streamOpen = true;
    res.status(statusCode);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    // A render or a long command says nothing for minutes: an empty line keeps
    // proxies and tunnels from closing the connection in the middle of the task.
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return clearInterval(heartbeat);
      try { res.write('\n'); } catch { clearInterval(heartbeat); }
    }, 15_000);
    heartbeat.unref();
  };
  const emit = (event) => {
    if (!wantsStream) return;
    try { openStream(); res.write(JSON.stringify(event) + '\n'); } catch { /* the client has disconnected */ }
  };
  const controller = new AbortController();
  let computerToken = '';
  let computerSession = null;
  let workspaceEntry = null;
  let workspaceRun = null;
  let conversationLock;
  let laboratory;
  /** @type {any} */ let recordedTurn;
  req.once('aborted', () => controller.abort());
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  try {
    const body = req.body || {};
    const kind = body.kind === 'agents' || Array.isArray(body.team) ? 'agents' : 'chat';
    if (body.conversationId) {
      conversationStore.ensure(req.user.id, body.conversationId, { kind, title: String(body.message || 'Conversation').slice(0, 80),
        projectPath: body.root || body.projectRoot, model: body.model, submodel: body.submodel });
      conversationLock = continuation.key(req.user.id, kind, body.conversationId);
      if (!req.messengerContinuation) {
        // Just stopped, then sent again: the previous turn needs a moment to end.
        for (let waited = 0; waited < 4000 && continuation.active.has(conversationLock) && !controller.signal.aborted; waited += 100) await new Promise((resolve) => { setTimeout(resolve, 100); });
        if (continuation.active.has(conversationLock)) { conversationLock = null; throw Object.assign(Error('Cette conversation travaille déjà dans une messagerie ou dans l’IDE.'), { status: 409 }); }
        continuation.active.add(conversationLock);
      }
      continuation.capture(req.user.id, kind, body.conversationId, { model: body.model, submodel: body.submodel, team: body.team,
        language: body.language || 'fr', permissionMode: body.permissionMode || 'supervised', reasoningLevel: body.reasoningLevel, systemPrompt: body.systemPrompt });
    }
    let conversation = null;
    if (body.conversationId) { try { conversation = conversationStore.find(req.user.id, body.conversationId, kind); } catch { /* unknown conversation: treated as a new one below */ } }
    if (conversation && !body.sessionId) body.sessionId = conversation.sessionId;
    if (conversation && (!Array.isArray(body.history) || !body.history.length)) body.history = conversation.apiHistory || [];
    const root = workspaceContext.agentRoot(body, req.user, path.join(DATA_DIR, 'chat-workspaces', req.user.id), conversation);
    const githubReadOnly = await githubIntegration.readOnly(req.user.id, root);
    const workspaceConfig = stableWorkspaceConfig(req);
    if (workspaceConfig.workspaceToken) {
      workspaceEntry = workspaceTokens.get(req.user.id);
      const terminal = terminalManager.get(String(body.terminalSessionId || ''), req.user.id);
      workspaceRun = { user: req.user, root, permissionMode: body.permissionMode || 'supervised', projectRoot: body.root || body.projectRoot || conversation?.projectPath, terminal: terminal ? { id: terminal.id, cwd: terminal.cwd, closed: terminal.closed } : null, selected: null };
    }
    const computerConfig = stableComputerConfig(req);
    const model = String(body.model || '');
    let message = String(body.message || '');
    const hre = /^\/hre(?:\s+([\s\S]*))?$/i.exec(message.trim());
    if (hre) {
      message = hre[1] || 'Vérifie l’ionisation de H avec atom et radial et compare les résultats aux références NIST.';
      body.systemPrompt = [science.qeComparison(message) ? science.qePrompt : science.prompt(Array.isArray(body.team)), body.systemPrompt].filter(Boolean).join('\n\n');
    }
    const qeStudy = hre && science.qeComparison(message);
    const skillCommand = !hre && /^\/(revers|skill|pentest)(?:\s+([\s\S]*))?$/.exec(message.trim());
    // `/name args`: a custom command (Markdown file) or an MCP prompt
    // (`/mcp__server__prompt`) becomes the prompt it stands for, the same way
    // in the IDE, the editor and the terminal.
    const slash = !hre && !skillCommand && /^\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})(?:\s+([\s\S]*))?$/.exec(message.trim());
    if (slash) {
      const mcpPrompt = /^mcp__([a-z0-9._-]+)__(.+)$/i.exec(slash[1]);
      if (mcpPrompt) {
        message = `PROMPT MCP /${slash[1]}\n\n${await resolveMcpPrompt(req, mcpPrompt[1].toLowerCase(), mcpPrompt[2], slash[2] || '')}`;
      } else {
        const command = commandsStore.get(skillsStore.directory(req.user.id), workspaceRun?.projectRoot || body.root || body.projectRoot || conversation?.projectPath || root, slash[1]);
        if (command) message = commandsStore.expand(command, slash[2] || '');
      }
    }
    if (skillCommand) {
      const words = (skillCommand[2] || '').trim();
      const name = skillCommand[1] === 'skill' ? words.split(/\s+/)[0] : skillCommand[1];
      const skill = skillsStore.get(req.user.id, root, name);
      if (skill.instructions.length > 160000) throw Object.assign(Error('Cette skill est trop longue pour une invocation explicite (160 000 caractères maximum).'), { status: 400 });
      body.systemPrompt = [body.systemPrompt, `SKILL EXPLICITEMENT DEMANDÉE : ${skill.name}\n${skill.instructions}`].filter(Boolean).join('\n\n');
      body.sessionId = undefined;
      if (name === 'revers' && !/(?:^|\s)--dynamic(?:\s|$)/.test(words)) body.permissionMode = 'read-only';
    }
    if ((!model && !Array.isArray(body.team)) || !message.trim()) {
      if (wantsStream) { openStream(400); res.write(JSON.stringify({ type: 'error', error: 'model/team and message are required' }) + '\n'); return res.end(); }
      return res.status(400).json({ error: 'model/team and message are required' });
    }
    // An image model has no agent loop: answer with the picture directly.
    if (!Array.isArray(body.team) && isGrokImageRequest(model, body.submodel)) {
      const result = { response: await generateGrokImage(req.user, { ...body, message }) };
      if (wantsStream) { emit({ type: 'done', result }); return res.end(); }
      return res.json(result);
    }
    // Say which key is missing instead of the core's bare "provider X non configuré".
    const builtIn = !Array.isArray(body.team) && modelCatalog.PROVIDERS.find(entry => entry.id === model);
    if (builtIn && builtIn.keyName && !userApiKeys(req.user)[builtIn.keyName]) {
      throw Object.assign(new Error(`${builtIn.label} (${builtIn.vendor}) n’a pas de clé API configurée. Ajoutez-la dans Paramètres › Clés API, ou choisissez un autre fournisseur.`), { status: 400 });
    }
    if (body.computerControl === true) {
      if (req.isMobile) return res.status(403).json({ error: 'Action indisponible en mode mobile.' });
      computerSession = await automationManager.start({ userId: req.user.id, permissionMode: body.permissionMode || 'supervised',
        // « Arrêter le travail » stops the whole turn, not only the mouse.
        onStop: () => controller.abort() });
      computerToken = computerConfig.computerToken || '';
      if (computerToken) computerRuns.set(computerToken, { session: computerSession, userId: req.user.id });
    }
    const selectedTeam = Array.isArray(body.team) ? body.team : null;
    if (selectedTeam) validateAgentTeam(selectedTeam);
    const ggufNames = selectedTeam
      ? [...new Set(selectedTeam.filter((agent) => agent.model?.provider === 'gguf').map((agent) => agent.model.model).filter(Boolean))]
      : model === 'gguf' ? [body.submodel] : [];
    if (ggufNames.length > 1) throw Object.assign(new Error('Une équipe ne peut charger qu’un modèle GGUF à la fois.'), { status: 400 });
    if (model === 'gguf' && !body.submodel) throw Object.assign(new Error('Aucun modèle GGUF sélectionné.'), { status: 400 });
    if (ggufNames.length) {
      const shared = sharedConfigForUser(req.user);
      await gguf.ensureEngine(ggufNames[0], (body.config && body.config.ggufVariant) || shared.ggufVariant, {
        ctx: (body.config && body.config.ggufCtx) || shared.ggufCtx,
        gpuLayers: (body.config && body.config.ggufGpuLayers) !== undefined ? body.config.ggufGpuLayers : shared.ggufGpuLayers,
      });
    }
    const modelFacts = selectedTeam ? null : await capabilitiesForUser(req.user, model, body.submodel);
    const team = selectedTeam ? await Promise.all(selectedTeam.map(async (agent) => {
      const facts = await capabilitiesForUser(req.user, agent.model?.provider, agent.model?.model);
      return {
        ...agent,
        ...(githubReadOnly ? { permissions: { ...agent.permissions, mode: 'read-only' } } : {}),
        model: {
          ...agent.model,
          ...(providerBinding(agent.model?.provider, agent.model?.model) || {}),
          reasoning: validEffort(facts, agent.model?.reasoning),
          capabilities: bindingCapabilities(facts),
        },
      };
    })) : null;
    const lead = providerBinding(model, body.submodel) || { provider: model, model: body.submodel };
    if (conversation) {
      recordedTurn = /** @type {any} */ ({ user: req.user.id, id: conversation.id, kind, body, turnId: crypto.randomUUID() });
      conversationStore.beginTurn(req.user.id, conversation.id, kind, body, recordedTurn.turnId);
    }
    const knownMemories = rustAgentBridge.knownMemories(hre ? undefined : body.sessionId);
    const remembered = generalMemory.recall(req.user.id, root, message, knownMemories);
    // A restore point before the agent touches anything (/rewind). It never
    // delays a turn by more than a few seconds.
    const checkpoint = await Promise.race([
      fileCheckpoints.create(req.user.id, root, String(body.message || '').slice(0, 100)),
      new Promise((resolve) => { const timer = setTimeout(() => resolve(null), 8000); timer.unref?.(); }),
    ]).catch(() => null);
    if (checkpoint) emit({ type: 'checkpoint', id: checkpoint.id, root });
    // A turn that did real work closes with a short report; a simple answer does not.
    const finalReport = body.language === 'en'
      ? 'FINAL REPORT: when this turn created or changed files, or ran significant work, end your final answer to the user with a short section titled "**Mini report**": 2 to 5 bullets saying what you did (files, commands, results, checks) and what is left or not verified. For a question, an explanation or a small talk, answer directly, without this section. Never invent an action you did not take.'
      : 'RAPPORT FINAL : si ce tour a créé ou modifié des fichiers, ou demandé un travail conséquent, termine ta réponse finale à l’utilisateur par une courte section intitulée « **Mini rapport** » : 2 à 5 puces qui disent ce que tu as fait (fichiers, commandes, résultats, vérifications) et ce qui reste à faire ou n’a pas été vérifié. Pour une question, une explication ou un simple échange, réponds directement, sans cette section. N’invente jamais une action que tu n’as pas faite.';
    const servers = await agentMcpServersFor(req.user);
    if (hre) {
      laboratory = science.open({ user: req.user.id, root, port: PORT, dataDir: DATA_DIR,
        pdf: /^pdf\s+"([^"]+)"/i.exec(message)?.[1], signal: controller.signal,
        emit: event => {
          if (recordedTurn) conversationEvents.append(recordedTurn.user, kind, conversation.id, recordedTurn.turnId, event);
          emit(event);
        } });
    }
    const result = /** @type {any} */ (await rustAgentBridge.run({
      userId: req.user.id,
      keys: userApiKeys(req.user),
      root,
      model: lead.provider,
      submodel: lead.model,
      modelCapabilities: modelFacts && bindingCapabilities(modelFacts),
      message: qeStudy ? (team?.length >= 2
        ? 'Quantum ESPRESSO H2. Execute only the MCP qe job specified in your role. Follow the assigned cutoff even if a colleague already returned an energy. No file or web access.'
        : 'Use mcp server hre tool qe twice with distance_pm=74, cell_bohr=20, cutoff_ry=50 and then cutoff_ry=60. No file or web access.')
        : remembered ? `${remembered}\n\nDEMANDE ACTUELLE :\n${message}` : message,
      request: message,
      knownMemories,
      systemPrompt: [body.systemPrompt, body.rolePrompt, extraDirsPrompt(body), `ÉTAT DE L'IDE : dossier des outils = ${root}. ${workspaceRun?.projectRoot ? 'Projet actif = ' + workspaceRun.projectRoot : 'Aucun projet sélectionné. Ce dossier est un espace de chat sans projet, pas le dossier d’installation de Zaalis.'} ${workspaceRun ? 'Utilise workspace list pour connaître les projets récents et le terminal avant de conclure qu’un projet est introuvable. Pour ouvrir un projet dans l’IDE et le terminal, utilise workspace open.' : ''}`,
        workspaceRun ? 'MÉMOIRE ET SKILLS AUTOMATIQUES : quand l’utilisateur exprime une préférence durable ou une convention, ou que tu établis un fait stable utile plus tard (commande de build, piège, configuration), enregistre-le sans demander avec workspace memory save (titre court, tags), après une recherche memory search pour éviter les doublons ; jamais de secret ni de donnée personnelle sensible. MÉMOIRE DES ERREURS, commune à tout l’IDE : devant une erreur qui résiste ou que tu ne comprends pas, cherche d’abord son message avec workspace memory search (réponse : solvedErrors) ; quand tu as enfin corrigé une erreur qui t’a demandé plusieurs essais ou beaucoup de temps, enregistre-la sans demander avec workspace memory save et input {action:"save", kind:"lesson", error: message exact, cause: cause réelle, solution: ce qui l’a corrigée et comment le vérifier, files}. Après une tâche réussie de plusieurs étapes que l’utilisateur pourrait redemander, propose une procédure réutilisable avec workspace skills propose (name, description, instructions : étapes vérifiées, pièges, vérifications) ; consulte skills list pour ne pas créer de doublon.' : '', finalReport].filter(Boolean).join('\n\n'),
      permissionMode: githubReadOnly ? 'read-only' : body.permissionMode || 'supervised',
      language: body.language || 'fr',
      reasoningLevel: validEffort(modelFacts, body.reasoningLevel),
      images: Array.isArray(body.images) ? body.images : [],
      history: Array.isArray(body.history) ? body.history : [],
      team: hre && team ? science.scienceTeam(team, message) : team,
      isolatedTurn: !!hre,
      sessionId: hre ? undefined : body.sessionId,
      conversationId: body.conversationId,
      mcpServers: laboratory ? [laboratory.server, ...servers.filter(s => s.id !== 'hre')] : servers,
      runtimeConfig: {
        githubReadOnly,
        // git push / gh in the agent's shell use the connected account, like
        // the user's own terminal — except in a project the user made read-only.
        ...(githubReadOnly || req.isMobile || req.isTunnel ? {} : { githubToken: githubIntegration.token(req.user.id) || undefined }),
        ollamaUrl: sharedConfigForUser(req.user).ollamaUrl,
        ggufUrl: `http://127.0.0.1:${gguf.enginePort}`,
        compatEndpoints: compatEndpointsFor(req.user),
        ...browserToolConfig(req),
        ...workspaceConfig,
        ...computerConfig,
      },
      signal: controller.signal,
    }, mirrorWebTools(req, event => {
      if (recordedTurn) {
        conversationEvents.append(recordedTurn.user, kind, conversation.id, recordedTurn.turnId, event);
        if (event.type === 'run_started') conversationStore.mutate(req.user.id, conversation.id, kind, saved => { saved.sessionId = event.sessionId; });
      }
      if (workspaceRun && event.type === 'rust_event' && event.event?.agent?.id) {
        const agent=event.event.agent, isolated=agent.workspace?.path;
        workspaceEntry.agents.set(String(agent.id),isolated ? {...workspaceRun,projectRoot:isolated,root:isolated,run:workspaceRun} : workspaceRun);
      }
      emit(event);
    })));
    if (laboratory) {
      result.hre = laboratory.receipts;
      const verified = laboratory.receipts.flatMap(r => Object.entries(r.checks || {}).map(([key, c]) =>
        '- ' + r.name + ' · ' + key + ' = ' + c.value + ' ' + c.unit + ' · Δ NIST ' + c.error_ppm.toFixed(2) + ' ppm · ' + r.id));
      const en = body.language === 'en';
      for (const {qe, id} of laboratory.receipts) {
        if (qe) verified.push('- H₂ · ' + qe.distance + ' pm · ' + qe.cell + ' bohr · ' + qe.cutoff + ' Ry → E = ' + qe.energy + ' Ry · ' + id);
      }
      const missing = ['atom', 'radial'].filter(name => new RegExp('\\b' + name + '\\b', 'i').test(message) && !laboratory.receipts.some(r => r.name === name));
      if (missing.length) {
        const warning = (en ? 'No calculation recorded for ' : 'Aucun calcul enregistré pour ') + missing.join(', ');
        emit({ type: 'hre_preview', id: crypto.randomUUID(), name: 'HRE', phase: 'error', error: warning });
        verified.push('- ' + warning);
      }
      const note = verified.length ? [(en ? '**HRE tool results**' : '**Résultats des outils HRE**'), ...verified].join('\n')
        : !laboratory.receipts.length ? (en ? 'HRE · No new result recorded.' : 'HRE · Aucun nouveau résultat enregistré.') : '';
      if (note) {
        const comparison = science.comparison(laboratory.receipts, en, message);
        result.hreSummary = [comparison, note].filter(Boolean).join('\n\n');
        if (comparison) {
          result.hreInterpretation = result.response;
          result.response = result.hreSummary;
        } else {
          result.response = [note, result.response && (en ? '**Model interpretation · unverified**' : '**Interprétation du modèle · à vérifier**'), result.response].filter(Boolean).join('\n\n');
        }
      }
    }
    if (recordedTurn) {
      conversationStore.finishTurn(req.user.id, conversation.id, kind, body, result, result.error || null);
      recordedTurn.finished = true;
    }
    if (checkpoint) result.checkpoint = { id: checkpoint.id, root };
    if (workspaceRun?.selected) { result.workspaceSelection = workspaceRun.selected; emit({ type: 'workspace_selected', ...Object(workspaceRun.selected) }); }
    if (workspaceRun && !skillCommand) {
      try { const drafted = skillsStore.draftFromTurn(req.user.id, message, result); if (drafted) { result.skillDraft = drafted; emit({ type: 'skill_drafted', skill: drafted }); } } catch (error) { errorJournal.record({ source: 'skills', code: 'draft_failed', message: 'Brouillon de skill non créé.', detail: error.message }); }
    }
    if (wantsStream) {
      emit({ type: 'done', result });
      return res.end();
    }
    return res.json(result);
  } catch (error) {
    if (recordedTurn && !recordedTurn.finished) {
      try { conversationStore.finishTurn(recordedTurn.user, recordedTurn.id, recordedTurn.kind, recordedTurn.body, null, error.message); } catch (error) { errorJournal.record({ source: 'conversation', code: 'turn_not_saved', message: 'Fin de tour non enregistrée.', detail: error.message }); }
    }
    if (wantsStream) {
      openStream(res.headersSent ? 200 : (error.status || 500));
      try { res.write(JSON.stringify({ type: 'error', error: error.message || String(error) }) + '\n'); } catch { /* the client has disconnected */ }
      return res.end();
    }
    return res.status(error.status || 500).json({ error: error.message || String(error) });
  } finally {
    laboratory?.close();
    if (conversationLock && !req.messengerContinuation) continuation.active.delete(conversationLock);
    if (workspaceEntry && workspaceRun) for (const [id, context] of workspaceEntry.agents) if (context === workspaceRun || context.run === workspaceRun) workspaceEntry.agents.delete(id);
    if (computerToken && computerRuns.get(computerToken)?.session === computerSession) computerRuns.delete(computerToken);
    if (computerSession) {
      try { await automationManager.complete(computerSession); } catch { try { await automationManager.stop(computerSession, 'Tache interrompue.'); } catch { /* already stopped */ } }
    }
  }
}

app.post('/api/agent-chat', rustAgentHttp);
app.post('/api/rust-agent-team', rustAgentHttp);

// POST /api/chat  { model, submodel, message, systemPrompt, config, reasoningLevel, images }
// images: [{ mime, data(base64) }]  — sent to vision-capable models only.
async function rustChatHttp(req, res, next) {
  const status = rustAgentBridge.status();
  const body = req.body || {};
  if (isGrokImageRequest(body.model, body.submodel)) return next();
  if (!status.enabled) return res.status(503).json({ error: 'Core Rust desactive.' });
  if (!status.available) {
    return res.status(503).json({ error: 'Binaire zaalis-agentd introuvable.' });
  }
  try {
    if (!body.model || !String(body.message || '').trim()) return res.status(400).json({ error: 'model and message are required' });
    if (body.model === 'gguf') {
      if (!body.submodel) return res.status(400).json({ error: 'Aucun modèle GGUF sélectionné.' });
      await gguf.ensureEngine(body.submodel, body.config && body.config.ggufVariant, { ctx: body.config && body.config.ggufCtx, gpuLayers: body.config && body.config.ggufGpuLayers });
    }
    const modelFacts = await capabilitiesForUser(req.user, body.model, body.submodel);
    const target = providerBinding(body.model, body.submodel) || { provider: String(body.model), model: body.submodel };
    const result = /** @type {any} */ (await rustAgentBridge.run({
      userId: req.user.id,
      keys: userApiKeys(req.user),
      root: workspaceContext.agentRoot(body, req.user, path.join(DATA_DIR, 'chat-workspaces', req.user.id)),
      model: target.provider,
      submodel: target.model,
      modelCapabilities: bindingCapabilities(modelFacts),
      sessionId: body.sessionId,
      conversationId: body.conversationId,
      message: String(body.message),
      systemPrompt: body.systemPrompt,
      permissionMode: 'read-only',
      language: body.language || 'fr',
      reasoningLevel: validEffort(modelFacts, body.reasoningLevel),
      images: Array.isArray(body.images) ? body.images : [],
      history: Array.isArray(body.history) ? body.history : [],
      mcpServers: await agentMcpServersFor(req.user),
      runtimeConfig: {
        ollamaUrl: (!req.isMobile && body.config && body.config.ollamaUrl) || sharedConfigForUser(req.user).ollamaUrl,
        ggufUrl: `http://127.0.0.1:${gguf.enginePort}`,
        compatEndpoints: compatEndpointsFor(req.user),
        ...browserToolConfig(req),
        ...stableWorkspaceConfig(req),
        ...stableComputerConfig(req),
      },
      signal: (() => {
        const controller = new AbortController();
        req.once('aborted', () => controller.abort());
        res.once('close', () => { if (!res.writableEnded) controller.abort(); });
        return controller.signal;
      })(),
    }, mirrorWebTools(req, () => {})));
    return res.json({
      response: result.response || '',
      thinking: result.thinking || undefined,
      usage: result.usage || undefined,
      ...(result.error ? { error: result.error } : {}),
    });
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.message || String(error) });
  }
}
app.post('/api/chat', rustChatHttp);

// Image generation is intentionally separate from the conversational core:
// xAI's image endpoint has no agent/tool loop to migrate.
app.post('/api/chat', async (req, res) => {
  const body = req.body || {};
  if (!isGrokImageRequest(body.model, body.submodel)) return res.status(400).json({ error: `Unknown model: ${body.model || ''}` });
  try {
    return res.json({ response: await generateGrokImage(req.user, body) });
  } catch (error) {
    return res.json({ error: error.message || String(error) });
  }
});

module.exports = {
  rustAgentHttp,
};
