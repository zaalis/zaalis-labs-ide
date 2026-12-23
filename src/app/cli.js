#!/usr/bin/env node
'use strict';

/*
 * zaalis CLI — a terminal client for the local zaalis server.
 *
 * Mirrors the Claude Code CLI experience: a welcome box, an interactive REPL,
 * slash-commands, and a non-interactive ("print") mode so it can be scripted
 * or piped. It speaks only to the local server (127.0.0.1) over HTTP and
 * reuses every endpoint the GUI already exposes (chat, models, keys, ...).
 *
 * No external dependencies — Node built-ins only, so it packages cleanly with
 * the same `pkg` toolchain as the server.
 */

const { createStreamState } = require('../cli/stream-state');
const { createConversationClient } = require('../cli/conversations');
const { createConversationController } = require('../cli/conversation-commands');
const { workspaceCommand } = require('../cli/workspace-commands');
const { createExtraCommands } = require('../cli/extra-commands');
const { ESC, bold, brand, clipText, dim, green, mdRender, out, termCols, termRows, vlen, yellow } = require('../cli/terminal-text');
const { APP_DIR, BASE, SESSIONS_DIR, VERSION, authed, configForCurrentModel, ensureAuth, ensureServer, getSharedRuntimeConfig, login, prompt, request, requestStream, requests, saveSession, session, streamModelPull, whoAmI } = require('../cli/connection');
const { PERMISSIONS, SUBMODELS, chooseModel, currentEffort, currentModelLabel, currentPermission, cyclePermission, gatherModels, listModels, loadEfforts, modelLabel } = require('../cli/models');
const { rawOff, rawOn, rawSelect, sourceCard, welcome } = require('../cli/terminal-screens');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawn } = require('child_process');

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------
const history = [];
const conversations = createConversationClient((method, endpoint, body) => authed(method, endpoint, body));

const conversationController = createConversationController({
  conversations, history, getSession: () => session, saveSession, persistConversation, projectRoot,
  output: (...args) => console.log(...args),
});
const { adoptConversation, ensureConversation, conversationCommand } = conversationController;

function projectRoot() {
  return process.cwd();
}

// ---------------------------------------------------------------------------
// Conversation persistence — /resume and `zaalis --continue` (Claude-Code-like)
// ---------------------------------------------------------------------------
function conversationFile() {
  const key = crypto.createHash('sha1').update(projectRoot().toLowerCase()).digest('hex').slice(0, 12);
  return path.join(SESSIONS_DIR, key + '.json');
}
function persistConversation() {
  try {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    fs.writeFileSync(conversationFile(), JSON.stringify({
      conversationId: conversationController.active?.id || null,
      sessionId: conversationController.active?.sessionId || null,
      cwd: projectRoot(),
      savedAt: Date.now(),
      model: session.model || null,
      submodel: session.submodel || null,
      history: history.slice(-40),
    }));
  } catch { /* the write that follows reports the error */ }
}
async function restoreConversation() {
  let snapshot = null;
  try { snapshot = JSON.parse(fs.readFileSync(conversationFile(), 'utf-8')); } catch { /* not valid JSON: the fallback applies */ }
  if (snapshot?.conversationId) {
    // Fail visibly if the shared conversation was deleted or access was lost.
    // Reconstructing a new session silently would lose runtime continuity.
    return adoptConversation(await conversations.get(snapshot.conversationId));
  }
  if (Array.isArray(snapshot?.history) && snapshot.history.length) {
    history.splice(0, history.length, ...snapshot.history);
    return snapshot;
  }
  const latest = (await conversations.list('', projectRoot())).find(item => !item.archived);
  return latest ? adoptConversation(await conversations.get(latest.id)) : null;
}

function isLocalModel(model) {
  return model === 'local' || model === 'gguf';
}

async function apiGet(pathname) {
  const r = await authed('GET', pathname);
  if (r.status < 200 || r.status >= 300 || (r.json && r.json.error)) {
    throw new Error((r.json && r.json.error) || `HTTP ${r.status}`);
  }
  return r.json || {};
}

async function apiPost(pathname, body) {
  const r = await authed('POST', pathname, body);
  if (r.status < 200 || r.status >= 300 || (r.json && r.json.error)) {
    throw new Error((r.json && r.json.error) || `HTTP ${r.status}`);
  }
  return r.json || {};
}

function cleanModelText(text) {
  return String(text || '')
    .replace(/<\|eos\|>/gi, '')
    .replace(/<\/s>/gi, '')
    .trim();
}

function isDangerousCommand(cmd) {
  const c = String(cmd || '');
  return [
    // Only what would wreck the PC or shared history: autonomous mode
    // runs everything else (rm -rf build, git reset, npm publish…).
    /\b(?:rm|rmdir|rd|del|erase|remove-item|ri)\b[^|;&]*?\s["']?(?:\/\*?|~[\\/]?|\$home|%userprofile%|\$env:userprofile|[a-z]:[\\/]?\*?|[a-z]:[\\/](?:windows|program files)[^\s"']*|[a-z]:[\\/]users(?:[\\/][^\\/\s"']+)?(?:[\\/](?:desktop|bureau|documents|downloads|pictures|images|music|videos|onedrive))?[\\/]?|\/(?:c|d|e)\/?|\/(?:etc|usr|bin|boot|home|users)(?:\/[^/\s]+)?\/?)["']?(?=\s|$)/i,
    /\bformat\s+[a-z]:/i, /\bmkfs\b/i, /\bdiskpart\b/i, /\b(?:clear-disk|format-volume|initialize-disk)\b/i,
    /\b(?:shutdown|reboot|poweroff|stop-computer|restart-computer)\b/i,
    /\bgit\s+push\b[\s\S]*(?:--force\b|\s-f\b|--force-with-lease|\s\+\S)/i
].some((re) => re.test(c));
}

async function confirmAction(desc, detail) {
  if (currentPermission().id === 'auto' && !/DANGEREUSE/i.test(desc)) return true;
  if (!process.stdin.isTTY) return false;
  const ans = await plainQuestion('Valider ? [o/N] ', () => {
    console.log('\n' + yellow('? ') + desc);
    if (detail) console.log(dim(String(detail).slice(0, 1200)));
  });
  return /^(o|oui|y|yes)$/i.test(String(ans).trim());
}

// A question answered with one line of text; '' without a terminal.
async function plainQuestion(label, before = () => {}) {
  if (!process.stdin.isTTY) return '';
  const wasRaw = !!(process.stdin.isTTY && process.stdin.isRaw);
  // This drops to a plain (non-raw) readline prompt, which owns stdin/stdout
  // directly — the pinned box must get out of the way for the duration, or
  // its border/placeholder fights with the prompt's own output.
  const wasBoxActive = boxActive;
  boxActive = false;
  if (wasRaw) rawOff();
  before();
  const ans = await prompt(label);
  if (wasRaw) rawOn();
  boxActive = wasBoxActive;
  return ans;
}

async function callChat(message, systemPrompt, hist) {
  const runtimeConfig = configForCurrentModel(await getSharedRuntimeConfig());
  const body = {
    model: session.model || 'claude',
    submodel: session.submodel || undefined,
    message,
    systemPrompt,
    config: runtimeConfig,
    history: (hist || history).slice(-20),
    reasoningLevel: currentEffort().level,
  };
  const r = await authed('POST', '/api/chat', body);
  if (r.status === 401) return { error: 'Session expirée — relancez `zaalis login`.' };
  if (r.status !== 200) return { error: (r.json && r.json.error) || `Erreur serveur (${r.status}).` };
  const text = cleanModelText((r.json && r.json.response) || '');
  return { text, thinking: cleanModelText(r.json && r.json.thinking), usage: r.json && r.json.usage };
}

// Short, human label for a streamed tool event ("read src/app.js", "grep …").
function agentToolLabel(event) {
  const tool = event.tool || 'outil';
  const input = event.input || {};
  const hint = input.path || input.file || input.pattern || input.command || input.cmd || input.query || '';
  return hint ? `${tool} ${String(hint).replace(/\n/g, ' ').slice(0, 60)}` : tool;
}

// Map a streamed agent event to terminal output: `status` updates the live
// spinner label (transient); `line` is appended permanently to the transcript.
function describeAgentEvent(event) {
  if (!event || !event.type) return {};
  switch (event.type) {
    case 'phase':
    case 'model_start':
      return { status: event.label || 'réflexion' };
    case 'tool_batch': {
      const n = Number(event.count || 0);
      return { status: `${n} ${n === 1 ? 'outil prévu' : 'outils prévus'}` };
    }
    case 'assistant_note': {
      const note = String(event.text || '').trim();
      return note ? { line: dim('  ▸ ' + note.replace(/\n/g, '\n    ')) } : {};
    }
    case 'tool_started':
      return { status: agentToolLabel(event) };
    case 'tool_done': {
      const name = agentToolLabel(event);
      const mark = event.error ? brand('✗') : (event.blocked ? dim('⊘') : brand('✓'));
      const summary = String(event.summary || name).replace(/\n/g, ' ');
      return { line: '  ' + mark + dim(' ' + summary), status: name };
    }
    default:
      return {};
  }
}

async function sendChat(message, hooks = {}) {
  let effectiveMessage = String(message || '');
  if (session.responseStyle === 'fast') {
    effectiveMessage += '\n\n[STYLE] Sois concis : reponses courtes et directes, peu de preambule.';
  } else if (session.responseStyle === 'deep') {
    effectiveMessage += '\n\n[STYLE] Sois approfondi : considere les cas limites, explique les compromis, et verifie via lectures/recherches si utile.';
  }
  const runtimeConfig = configForCurrentModel(await getSharedRuntimeConfig());
  const conversation = await ensureConversation(effectiveMessage);
  const live = createStreamState();
  const body = {
    model: session.model || 'claude',
    submodel: session.submodel || undefined,
    message: effectiveMessage,
    conversationId: conversation.id,
    sessionId: conversation.sessionId || undefined,
    persistTurn: true,
    root: projectRoot(),
    permissionMode: currentPermission().id,
    language: 'fr',
    config: runtimeConfig,
    history: history.slice(-24),
    reasoningLevel: currentEffort().level,
    addDirs: extraCommands.extraDirs(),
    stream: true,
  };
  const onEvent = event => {
    const delta = live.accept(event);
    if (live.state.sessionId) conversation.sessionId = live.state.sessionId;
    if (delta && typeof hooks.onDelta === 'function') hooks.onDelta(delta);
    if (['permission_required','plan_required','budget_required','clarification_required'].includes(event.type)) { decisionQueue = decisionQueue.then(() => terminalDecision(event)).catch(error => console.error('Décision : ' + error.message)); }
    else if (typeof hooks.onEvent === 'function') hooks.onEvent(event);
  };
  const r = await requestStream('POST', '/api/agent-chat', { body, cookie: session.cookie, onEvent });
  if (r.status === 401) return { error: 'Session expirée — relancez `zaalis login`.' };
  if (r.status !== 200) return { error: (r.json && r.json.error) || `Erreur serveur (${r.status}).` };
  if (hooks.stop) hooks.stop();

  const json = r.json || {};
  if (json.error) return { error: json.error };
  history.push({ role: 'user', content: effectiveMessage });
  if (json.sessionId) conversation.sessionId = json.sessionId;
  const toolMemory = Array.isArray(json.toolResults) && json.toolResults.length
    ? '\n\n[Outils utilises]\n' + json.toolResults
        .map((t) => `[${t.tool || 'outil'}] ${t.summary || ''}\n${String(t.text || '').slice(0, 4000)}`)
        .join('\n\n')
    : '';
  const todoMemory = Array.isArray(json.todos) && json.todos.length
    ? '\n\n[TODO STATE]\n' + json.todos
        .map((t) => `- [${t.status || 'pending'}] ${t.content || ''}`)
        .join('\n')
    : '';
  const text = cleanModelText(json.response || '');
  history.push({ role: 'assistant', content: text + toolMemory + todoMemory });
  persistConversation();

  return {
    text: text || '(action effectuee)',
    thinking: cleanModelText(json.thinking || ''),
    events: Array.isArray(json.events) ? json.events : [],
    streamed: !!(onEvent && r.streamed),
    liveText: !!live.state.text,
  };
}

// ---------------------------------------------------------------------------
// Slash commands (the autocomplete menu)
// ---------------------------------------------------------------------------
const SLASH = [
  { name: 'help', category: 'general', desc: 'liste toutes les commandes' },
  { name: 'clear', category: 'general', desc: 'effacer le contexte' },
  { name: 'compact', category: 'general', desc: 'compacter le contexte' },
  { name: 'reset', category: 'general', desc: 'reinitialisation locale' },
  { name: 'grep', category: 'tools', desc: 'chercher un motif', usage: '<motif> [chemin]', args: true },
  { name: 'search', category: 'tools', desc: 'recherche dans le navigateur intégré de zaalis IDE (--externe : navigateur du PC)', usage: '[--externe] <requete>', args: true },
  { name: 'deep-search', category: 'tools', desc: 'recherche web approfondie avec sources', usage: '<requete>', args: true },
  { name: 'glob', category: 'tools', desc: 'trouver des fichiers', usage: '<**/*.js>', args: true },
  { name: 'diff', category: 'tools', desc: 'afficher le diff Git', usage: '[staged|unstaged]' },
  { name: 'run', category: 'tools', desc: 'executer une commande', usage: '<commande>', args: true },
  { name: 'files', category: 'tools', desc: 'lister les fichiers du projet' },
  { name: 'review', category: 'review', desc: 'revue du diff Git local, ou d une pull request', usage: '[numéro de PR]', args: true },
  { name: 'security-review', category: 'review', desc: 'revue securite du diff' },
  { name: 'context', category: 'context', desc: 'afficher le contexte courant' },
  { name: 'status', category: 'context', desc: 'etat du CLI et du projet' },
  { name: 'doctor', category: 'context', desc: 'verifier l environnement' },
  { name: 'version', category: 'context', desc: 'version de zaalis' },
  { name: 'cost', category: 'context', desc: 'estimation tokens / cout' },
  { name: 'usage', category: 'context', desc: 'estimation tokens / cout' },
  { name: 'summary', category: 'context', desc: 'resumer la session' },
  { name: 'memory', category: 'context', desc: 'mémoire des corrections : list, on, off, delete' },
  { name: 'knowledge', category: 'context', desc: 'mémoire générale : list, add, delete', args: true },
  { name: 'plan', category: 'mode', desc: 'mode plan sans modification' },
  { name: 'permissions', category: 'mode', desc: 'changer le mode permissions', usage: '[plan|supervised|semi|auto]' },
  { name: 'model', category: 'mode', desc: 'changer de modele', usage: '[modele]', args: true },
  { name: 'connect', category: 'mode', desc: 'connecter un abonnement : chatgpt, xai, minimax' },
  { name: 'experiences', category: 'project', desc: 'memoire des corrections : list, on, off, delete' },
  { name: 'models', category: 'mode', desc: 'lister les modeles' },
  { name: 'effort', category: 'mode', desc: 'niveau de raisonnement' },
  { name: 'fast', category: 'mode', desc: 'reponses courtes' },
  { name: 'deep', category: 'mode', desc: 'reponses approfondies' },
  { name: 'init', category: 'project', desc: 'creer ZAALIS.md' },
  { name: 'remember', category: 'project', desc: 'ajouter une note a ZAALIS.md', usage: '<note>', args: true },
  { name: 'resume', category: 'project', desc: 'lister/rechercher les sessions et en reprendre une' },
  { name: 'export', category: 'project', desc: 'exporter la session' },
  { name: 'agents', category: 'project', desc: 'agents disponibles' },
  { name: 'cwd', category: 'project', desc: 'dossier courant' },
  { name: 'think', category: 'misc', desc: 'deplier la derniere reflexion' },
  { name: 'session', category: 'project', desc: 'lister les conversations partagées' },
  { name: 'sessions', category: 'project', desc: 'lister ou rechercher les conversations', args: true },
  { name: 'fork', category: 'project', desc: 'forker la conversation active', args: true },
  { name: 'rename', category: 'project', desc: 'renommer la conversation active', args: true },
  { name: 'archive', category: 'project', desc: 'archiver la conversation (off pour restaurer)' },
  { name: 'delete', category: 'project', desc: 'supprimer la conversation avec son identifiant', args: true },
  { name: 'tools', category: 'tools', desc: 'chercher un outil ou describe <nom>', args: true },
  { name: 'tasks', category: 'project', desc: 'list, create, run, cancel, pause, enable, delete', args: true },
  { name: 'exit', category: 'general', desc: 'quitter' },
  { name: 'quit', category: 'general', desc: 'quitter' },
];

// /mcp, /skills, /rewind, /commit… share the server routes used by the IDE.
const extraCommands = createExtraCommands({
  request: (method, pathname, body) => authed(method, pathname, body),
  projectRoot: () => projectRoot(),
  get session() { return session; },
  saveSession: (value) => saveSession(value),
  confirmAction: (desc, detail) => confirmAction(desc, detail),
  question: (label) => plainQuestion(label),
  out: (text) => console.log(text),
  color: { bold, dim, green, brand, yellow },
});
SLASH.splice(SLASH.findIndex((c) => c.name === 'exit'), 0, ...extraCommands.specs);
// Custom commands (.md files) and MCP prompts, loaded from the server.
const allSlash = () => [...SLASH, ...extraCommands.dynamicList().filter((d) => !SLASH.some((c) => c.name === d.name))];

// Last reasoning text from the model, kept folded — `/think` expands it.
let lastThinking = '';
let decisionActive = false;
let decisionQueue = Promise.resolve();

// Picker: choose source (provider or local model) → for a cloud provider,
// choose the exact sub-model (Grok 4.3, Claude Opus 4.8, …) → choose the
// reasoning effort → load.
async function rawPickModel() {
  const m = await gatherModels();

  // Step 1 — source (cloud provider, or a specific local model)
  const sources = [];
  m.cloud.forEach((x) => sources.push({ kind: 'cloud', id: x.id, label: `${x.label} ${dim('[' + x.id + ']')}`, ready: x.ready, models: x.models }));
  m.ollama.forEach((n) => sources.push({ kind: 'set', model: 'local', submodel: n, label: `${n} ${dim('[local]')}` }));
  m.gguf.forEach((n) => { const name = typeof n === 'string' ? n : n.name; sources.push({ kind: 'set', model: 'gguf', submodel: name, label: `${name} ${dim('[gguf]')}` }); });

  const si = await rawSelect({
    title: '\n' + bold(' Choisir un modèle') + dim('   ↑↓ naviguer · ⏎ valider · Échap'),
    items: sources.map((s) => ({ label: s.label + (s.ready === false ? dim(' (pas de clé)') : '') })),
  });
  if (si < 0) return;
  const src = sources[si];

  let model, submodel;
  if (src.kind === 'cloud') {
    // Step 2 — exact sub-model for this provider
    const subs = src.models || SUBMODELS[src.id] || [];
    if (!subs.length) { console.log('Catalogue indisponible pour ce compte.'); return; }
    const sj = await rawSelect({
      title: '\n' + bold(' Version ') + src.id + dim('   ↑↓ · ⏎ valider · Échap'),
      items: subs.map((id) => ({ label: modelLabel(id), hint: id })),
    });
    if (sj < 0) return;
    model = src.id; submodel = subs[sj];
  } else {
    model = src.model; submodel = src.submodel;
  }

  // Final step — reasoning effort for the chosen model
  const list = await loadEfforts(model, submodel);
  const med = list.findIndex((e) => e.label === 'MED');
  const def = model.startsWith("compat:") ? 0 : med >= 0 ? med : Math.floor(list.length / 2);
  const ei = await rawSelect({
    title: '\n' + bold(' Réflexion pour ') + modelLabel(submodel || model) + dim('   ↑↓ · ⏎ charger · Échap'),
    items: list.map((e) => ({ label: e.label })),
    startIdx: def,
  });
  if (ei < 0) return;

  session.model = model; session.submodel = submodel; session.reasoningLevel = list[ei].level;
  saveSession(session);
  console.log(green('✓ ') + 'Modèle chargé : ' + currentModelLabel() + dim('  · réflexion ' + list[ei].label));
}

// Arrow-key effort picker for the current model.
async function pickEffort() {
  const list = await loadEfforts(session.model || 'claude', session.submodel);
  const items = list.map((e) => ({ label: e.label, level: e.level }));
  const cur = list.findIndex((e) => e.level === currentEffort().level);
  const idx = await rawSelect({
    title: '\n' + bold(' Effort de raisonnement') + dim('   ↑↓ · ⏎ valider · Échap'),
    items: items.map((it, i) => ({ label: it.label + (i === cur ? dim('  (actuel)') : ''), level: it.level })),
  });
  if (idx < 0) return;
  session.reasoningLevel = items[idx].level; saveSession(session);
  console.log(green('✓ ') + 'Effort : ' + items[idx].label);
}

function printHelp() {
  const labels = {
    general: 'General',
    tools: 'Outils',
    review: 'Revue',
    context: 'Contexte',
    mode: 'Mode',
    project: 'Projet',
    git: 'Git',
    misc: 'Divers',
    custom: 'Commandes personnalisees',
    mcp: 'Prompts MCP',
  };
  const order = ['general', 'tools', 'git', 'review', 'context', 'mode', 'project', 'misc', 'custom', 'mcp'];
  console.log('');
  console.log(bold(' Commandes slash'));
  for (const cat of order) {
    const items = allSlash().filter((c) => c.category === cat);
    if (!items.length) continue;
    console.log('\n' + dim(labels[cat] || cat));
    for (const c of items) {
      const usage = c.usage ? ' ' + c.usage : '';
      console.log(`  ${('/' + c.name + usage).padEnd(34)} ${c.desc}`);
    }
  }
  console.log('');
}

function parseArgs(s) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s || '')) !== null) out.push(m[1] != null ? m[1] : (m[2] != null ? m[2] : m[3]));
  return out;
}

function printRows(title, rows) {
  console.log('\n' + bold(title));
  for (const [k, v] of rows) console.log(`  ${dim(String(k).padEnd(16))} ${v}`);
  console.log('');
}

function printBlock(title, text) {
  console.log('\n' + bold(title));
  console.log(String(text || '').trim() || dim('(vide)'));
  console.log('');
}

async function printProjectFiles() {
  const data = await apiGet(`/api/files?root=${encodeURIComponent(projectRoot())}`);
  const list = Array.isArray(data) ? data : [];
  printBlock('Fichiers', list.map((x) => `${x.isDirectory ? '▸' : ' '} ${x.path || x.name}`).join('\n'));
}

async function runReadOnlyReview(kind) {
  const data = await apiGet(`/api/gitdiff?root=${encodeURIComponent(projectRoot())}`);
  if (!data.available) { console.log(brand('✗ ') + 'git est indisponible.'); return; }
  if (!data.repo) { console.log(brand('✗ ') + 'Ce dossier n est pas un depot Git.'); return; }
  const diff = [data.staged, data.unstaged].filter(Boolean).join('\n').slice(0, 40000);
  if (!diff.trim()) { console.log(dim('Aucun diff a relire.')); return; }
  const security = kind === 'security-review';
  const sys = security
    ? 'Tu es un relecteur securite senior. Relis uniquement le diff fourni. Cherche secrets, injections, auth/session, stockage dangereux, commandes shell. Donne les constats avec severite et fichier:ligne si possible.'
    : 'Tu es un relecteur de code senior. Relis uniquement le diff fourni. Donne les constats par severite, les questions, puis un resume court.';
  const promptText = (security ? 'Revue securite de ce diff:\n\n' : 'Revue de ce diff:\n\n') + '```diff\n' + diff + '\n```';
  const stop = startThinkingAnimation(security ? 'revue securite' : 'revue');
  try {
    const data2 = await callChat(promptText, sys, []);
    stop();
    if (data2.error) console.log(brand('✗ ') + data2.error);
    else console.log(mdRender(data2.text) + '\n');
  } catch (e) {
    stop();
    console.log(brand('✗ ') + ((e && e.message) || e));
  }
}

async function runDeepSearchCli(query) {
  if (!query) { console.log(dim('Usage: /deep-search <requete>')); return; }

  let stop = startThinkingAnimation('deep search');
  let payload;
  try {
    const r = await authed('POST', '/api/deep-search', { query, maxResults: 8, maxPages: 5, openTabs: 5 });
    payload = r.json || {};
    if (r.status < 200 || r.status >= 300 || payload.error) {
      stop();
      if (payload.error === 'offline_mode') console.log(brand('! ') + (payload.message || 'Mode local securise actif : recherche approfondie impossible.'));
      else if (payload.error === 'browser_unavailable') console.log(brand('✗ ') + 'Navigateur integre indisponible : ouvrez l application zaalis IDE.');
      else console.log(brand('Erreur ') + (payload.message || payload.error || `HTTP ${r.status}`));
      return;
    }
  } catch (e) {
    stop();
    console.log(brand('Erreur ') + ((e && e.message) || e));
    return;
  }
  stop();

  const results = Array.isArray(payload.results) ? payload.results : [];
  const opened = Array.isArray(payload.opened) ? payload.opened.length : 0;
  printRows('Deep search', [
    ['requete', query],
    ['sources', String(results.length)],
    ['onglets', String(opened)],
  ]);
  console.log('\n' + bold('Sources'));
  if (!results.length) console.log(dim('(aucune)'));
  else results.forEach((r, i) => console.log(sourceCard(i + 1, r)));
  console.log('');
  if (!results.length) return;

  const context = results.map((r, i) =>
    `[${i + 1}] ${r.title || r.url}\nURL: ${r.url}\nSearch query: ${r.sourceQuery || query}\nSnippet: ${r.snippet || ''}\nPage title: ${r.title || ''}\nDescription: ${r.description || ''}\nExcerpt:\n${r.excerpt || r.error || ''}`
  ).join('\n\n---\n\n');
  const sys = 'Tu es un analyste senior de recherche web dans zaalis IDE. Utilise uniquement les sources fournies et signale clairement les incertitudes. Redige un mini rapport cite et compact : une reponse directe, 3 a 5 constats verifies, les limites ou preuves manquantes, puis une section Sources avec liens Markdown. Recoupe les affirmations entre sources quand c est possible, privilegie les sources primaires/officielles, n invente jamais de dates, chiffres, citations ou liens, et garde un ton professionnel.';
  const promptText = `Question de deep search : ${query}\n\nSources collectees :\n\n${context}\n\nRends maintenant le mini rapport. Chaque affirmation appuyee par une source doit etre citee avec un lien Markdown.`;

  stop = startThinkingAnimation('synthese');
  try {
    const data = await callChat(promptText, sys, []);
    stop();
    if (data.error) console.log(brand('✗ ') + data.error);
    else {
      history.push({ role: 'user', content: `/deep-search ${query}` });
      history.push({ role: 'assistant', content: data.text });
      console.log(mdRender(data.text) + '\n');
    }
  } catch (e) {
    stop();
    console.log(brand('Erreur ') + ((e && e.message) || e));
  }
}

async function runSlashCommand(ev, me) {
  const name = (ev.name || '').toLowerCase();
  const arg = (ev.arg || '').trim();
  const spec = SLASH.find((c) => c.name === name);
  if (!spec) {
    // A custom command or an MCP prompt: the server expands it, send as chat.
    const known = await extraCommands.refresh(true).catch(() => []);
    if (known.some((c) => c.name === name)) return { chat: ev.raw || `/${name} ${arg}`.trim() };
    console.log(brand('✗ ') + `Commande inconnue : /${name}`); return;
  }
  const handled = await extraCommands.run(name, arg, { history, permission: currentPermission().id });
  if (handled) return handled === true ? undefined : handled;

  if (['session','sessions','resume','fork','rename','archive','delete'].includes(name)) { await conversationCommand(name, arg); return; }
  if (['tools','tasks','knowledge'].includes(name)) {
    const result = await workspaceCommand(name, arg, { request: authed, root: projectRoot(), model: session.model, submodel: session.submodel });
    printBlock(name, JSON.stringify(result, null, 2)); return;
  }
  if (name === 'exit' || name === 'quit') return 'exit';
  if (name === 'help') { printHelp(); return; }
  if (name === 'model') { arg ? await chooseModel(arg) : await runPicker(rawPickModel); return; }
  if (name === 'connect') { await connectSubscription(arg); return; }
  if (name === 'experiences' || name === 'memory') { await experienceCommand(arg); return; }
  if (name === 'models') { await listModels(); return; }
  if (name === 'effort') { await runPicker(pickEffort); return; }
  if (name === 'think') {
    if (lastThinking) console.log('\n' + brand('💭 Réflexion') + '\n' + dim(lastThinking) + '\n');
    else console.log(dim('Aucune réflexion pour le dernier message.'));
    return;
  }
  if (name === 'clear') {
    history.length = 0; conversationController.active = null; lastThinking = ''; transcript.length = 0; persistConversation();
    emit(welcome(me, process.cwd())); emit(dim('Contexte effacé.'));
    return;
  }
  if (name === 'cwd') { console.log(dim(process.cwd())); return; }
  if (name === 'version') { console.log(`zaalis CLI v${VERSION}`); return; }
  if (name === 'status' || name === 'context') {
    let branch = '—';
    try { const d = await apiGet(`/api/doctor?root=${encodeURIComponent(projectRoot())}`); branch = d.projectGit || branch; } catch { /* unavailable: the previous state is kept */ }
    printRows(name === 'status' ? 'Etat' : 'Contexte', [
      ['modele', currentModelLabel()],
      ['dossier', projectRoot()],
      ['branche', branch],
      ['permission', currentPermission().label],
      ['effort', currentEffort().label],
      ['style', session.responseStyle || 'normal'],
      ['messages', String(history.length)],
    ]);
    return;
  }
  if (name === 'permissions') {
    const mode = arg.toLowerCase();
    if (!mode) {
      printRows('Permissions', PERMISSIONS.map((p) => [p.id === currentPermission().id ? '-> ' + p.id : p.id, p.label]));
      return;
    }
    if (!PERMISSIONS.some((p) => p.id === mode)) { console.log(brand('✗ ') + 'Mode inconnu.'); return; }
    session.permissionMode = mode; saveSession(session);
    console.log(green('✓ ') + 'Permission : ' + currentPermission().label);
    return;
  }
  if (name === 'plan') {
    session.permissionMode = 'plan'; saveSession(session);
    console.log(green('✓ ') + 'Mode Plan active : lectures et propositions, sans modifications.');
    return;
  }
  if (name === 'fast' || name === 'deep') {
    session.responseStyle = session.responseStyle === name ? 'normal' : name;
    saveSession(session);
    console.log(green('✓ ') + `Style : ${session.responseStyle || 'normal'}`);
    return;
  }
  if (name === 'doctor') {
    const d = await apiGet(`/api/doctor?root=${encodeURIComponent(projectRoot())}`);
    printRows('Doctor', [
      ['node', d.node || '—'],
      ['npm', d.npm && d.npm.version || '—'],
      ['git', d.git && d.git.version || '—'],
      ['ripgrep', d.rg && d.rg.available ? d.rg.version : 'absent'],
      ['ollama', d.ollama && d.ollama.reachable ? `${d.ollama.models} modeles` : 'off'],
      ['gguf', d.gguf ? d.gguf.variant : '—'],
      ['installer', d.installer ? 'present' : 'absent'],
    ]);
    return;
  }
  if (name === 'grep') {
    const toks = parseArgs(arg);
    if (!toks.length) { console.log(dim('Usage: /grep <motif> [chemin]')); return; }
    const d = await apiPost('/api/grep', { root: projectRoot(), pattern: toks[0], path: toks[1] || '', ignoreCase: true });
    const rows = (d.results || []).map((r) => `${r.file}:${r.line}: ${r.text}`).join('\n');
    printBlock(`grep · ${toks[0]}`, rows || 'Aucun resultat.');
    return;
  }
  if (name === 'deep-search') { await runDeepSearchCli(arg); return; }
  if (name === 'search') {
    const external = /^(--externe|--external|--ext)(\s|$)/i.test(arg || '');
    const query = String(arg || '').replace(/^(--externe|--external|--ext)(\s|$)/i, '').trim();
    if (!query) { console.log(dim('Usage: /search [--externe] <requete>')); return; }
    try {
      // Par defaut : navigateur integre de l'application zaalis IDE ouverte.
      // --externe : navigateur par defaut du PC, sur demande explicite.
      const r = await authed('GET', `/api/browser-search?q=${encodeURIComponent(query)}&mode=newtab${external ? '&external=1' : ''}`);
      const body = r.json || {};
      if (r.status >= 200 && r.status < 300 && !body.error) {
        console.log(green('OK ') + (external ? 'Recherche ouverte dans le navigateur du PC : ' : 'Recherche ouverte dans le navigateur integre de zaalis IDE : ') + query);
      } else if (body.error === 'offline_mode') {
        console.log(brand('! ') + (body.message || 'Mode local securise actif : recherche impossible.'));
      } else if (body.error === 'browser_unavailable') {
        console.log(brand('✗ ') + 'Navigateur integre indisponible : ouvrez l application zaalis IDE, ou utilisez /search --externe.');
      } else {
        console.log(brand('Erreur ') + (body.error || `HTTP ${r.status}`));
      }
    } catch (e) {
      console.log(brand('Erreur ') + ((e && e.message) || e));
    }
    return;
  }
  if (name === 'glob') {
    const pattern = arg || '**/*';
    const d = await apiGet(`/api/glob?root=${encodeURIComponent(projectRoot())}&pattern=${encodeURIComponent(pattern)}`);
    printBlock(`glob · ${pattern}`, (d.files || []).join('\n') || 'Aucun fichier.');
    return;
  }
  if (name === 'diff') {
    const d = await apiGet(`/api/gitdiff?root=${encodeURIComponent(projectRoot())}`);
    if (!d.available) { console.log(brand('✗ ') + 'git est indisponible.'); return; }
    if (!d.repo) { console.log(brand('✗ ') + 'Ce dossier n est pas un depot Git.'); return; }
    const which = arg.toLowerCase();
    const diff = which === 'staged' ? d.staged : which === 'unstaged' ? d.unstaged : [d.staged, d.unstaged].filter(Boolean).join('\n');
    printBlock(`git diff ${which || ''}`.trim(), (d.status || '').trim() + (diff ? '\n\n' + diff : '\n\n(arbre propre)'));
    return;
  }
  if (name === 'run') {
    if (!arg) { console.log(dim('Usage: /run <commande>')); return; }
    const dangerous = isDangerousCommand(arg);
    const needAsk = dangerous || ['supervised', 'semi'].includes(currentPermission().id);
    if (currentPermission().id === 'plan') { console.log(dim('Mode Plan: commande bloquee.')); return; }
    if (needAsk && !(await confirmAction(`Executer ${dangerous ? 'une commande DANGEREUSE' : 'une commande'}`, arg))) return;
    const d = await apiPost('/api/exec', { command: arg, cwd: projectRoot() });
    printBlock(`$ ${arg}`, ((d.stdout || '') + (d.stderr ? '\n' + d.stderr : '')).trim() || '(aucune sortie)');
    return;
  }
  if (name === 'files') { await printProjectFiles(); return; }
  if (name === 'cost' || name === 'usage') {
    const chars = history.reduce((n, h) => n + String(h.content || '').length, 0);
    printRows('Usage', [['messages', String(history.length)], ['tokens est.', String(Math.ceil(chars / 4))], ['cout', isLocalModel(session.model) ? '0 (local)' : 'n/d']]);
    return;
  }
  if (name === 'init') {
    const body = `# ${path.basename(projectRoot())}\n\nNotes de projet pour l assistant IA (zaalis CLI).\n\n## Vue d ensemble\n- \n\n## Commandes\n- Install: \n- Build: \n- Test: \n- Run: \n`;
    try { await apiGet(`/api/file?root=${encodeURIComponent(projectRoot())}&path=ZAALIS.md`); console.log(dim('ZAALIS.md existe deja.')); return; } catch { /* unavailable: the previous state is kept */ }
    if (!(await confirmAction('Creer ZAALIS.md', body))) return;
    await apiPost('/api/file', { root: projectRoot(), path: 'ZAALIS.md', content: body });
    console.log(green('✓ ') + 'ZAALIS.md cree.');
    return;
  }
  if (name === 'remember') {
    if (!arg) { console.log(dim('Usage: /remember <note>  (ou tape « # ma note »)')); return; }
    let current = '';
    try {
      const d = await apiGet(`/api/file?root=${encodeURIComponent(projectRoot())}&path=ZAALIS.md`);
      current = typeof d.content === 'string' ? d.content : '';
    } catch { /* unavailable: the previous state is kept */ }
    const base = current
      ? current.replace(/\s+$/, '') + '\n'
      : `# ${path.basename(projectRoot())}\n\nNotes de projet pour l assistant IA (zaalis CLI).\n\n## Notes\n`;
    await apiPost('/api/file', { root: projectRoot(), path: 'ZAALIS.md', content: base + `- ${arg}\n` });
    console.log(green('✓ ') + 'Note ajoutee a ZAALIS.md');
    return;
  }
  if (name === 'export') {
    const file = path.join(projectRoot(), `zaalis-cli-${Date.now()}.md`);
    const md = history.map((h) => `**${h.role}**\n\n${h.content}\n`).join('\n---\n\n');
    fs.writeFileSync(file, md, 'utf-8');
    console.log(green('✓ ') + `Export : ${file}`);
    return;
  }
  if (name === 'summary') {
    if (!history.length) { console.log(dim('Rien a resumer.')); return; }
    const data = await callChat('Resume cette session en trois parties: faits, etat actuel, prochaines etapes.\n\n' + history.map((h) => `${h.role}: ${h.content}`).join('\n').slice(0, 12000), 'Tu resumes une session de code de facon concise.', []);
    console.log(data.error ? brand('✗ ') + data.error : mdRender(data.text) + '\n');
    return;
  }
  if (name === 'review' || name === 'security-review') { await runReadOnlyReview(name); return; }
  if (name === 'compact') {
    if (history.length <= 6) { console.log(dim('Rien a compacter.')); return; }
    const older = history.slice(0, -4);
    const recent = history.slice(-4);
    const data = await callChat('Resume ce contexte en moins de 250 mots, en gardant fichiers, decisions et faits importants:\n\n' + older.map((h) => `${h.role}: ${h.content}`).join('\n'), 'Tu compactes un historique de conversation.', []);
    if (data.error) console.log(brand('✗ ') + data.error);
    else { history.length = 0; history.push({ role: 'user', content: '[Resume du contexte precedent] ' + data.text }, ...recent); console.log(green('✓ ') + 'Contexte compacte.'); }
    return;
  }
  if (name === 'reset') {
    if (!(await confirmAction('Reinitialiser la session CLI locale', 'Efface le contexte courant, le style de reponse et le mode de permission. La connexion est conservee.'))) return;
    history.length = 0; conversationController.active = null; lastThinking = ''; delete session.responseStyle; delete session.permissionMode; saveSession(session);
    console.log(green('✓ ') + 'Session CLI reinitialisee.');
    return;
  }
  if (name === 'agents') {
    console.log(dim('Le mode Agents complet est disponible dans l IDE. Le CLI utilise le modele courant.'));
  }
}

// ---------------------------------------------------------------------------
// Interactive REPL — raw-mode bordered input with a slash autocomplete menu
// ---------------------------------------------------------------------------

// --- Immediate-mode renderer (bottom-anchored input, like Claude Code) -------
// Everything shown above the prompt lives in `transcript` (one entry per
// logical line). On EVERY visual change — keystroke, new output, or a terminal
// resize — we repaint the whole screen in place from this model: the
// conversation tail on top, the input box pinned to the bottom. No scroll
// regions and no reliance on the terminal's scrollback, so a resize can never
// leave stale box fragments behind — it simply repaints at the new size.
let transcript = [];
let inBuf = '', inCur = 0, inMenuIdx = 0;
let boxActive = false;     // draw the input box? (off during modal pickers)
let pendingLine = null;    // transient line just above the box (thinking spinner)
let scrollOffset = 0;      // rows scrolled UP from the bottom of the conversation
let followTail = true;     // auto-stick to the newest output unless scrolled up
const SCROLL_STEP = 3;     // lines per wheel/arrow tick (snappy but still precise)
// Scroll the conversation: n>0 goes UP into history, n<0 back toward the bottom.
// followTail tracks whether we're pinned to the newest output (offset 0).
function scrollLines(n) {
  scrollOffset = Math.max(0, scrollOffset + n);
  followTail = scrollOffset === 0;
  repaint();
}
function scrollPage(dir) { scrollLines(dir * Math.max(1, termRows() - 4)); }
let inputMode = 'normal';  // normal | answering
const queuedMessages = [];
let queuedInput = null;    // next pending { kind, text/name/arg, raw } while AI answers
let queueNotice = null;
let queueNoticeTimer = null;
let bracketPaste = false;
let bracketPasteText = '';

// Use the terminal's ALTERNATE screen buffer: it has no scrollback, so the
// terminal itself can't be scrolled into stale repaints — scrolling the
// conversation is handled in-app instead (mouse wheel / arrows). ?1007h turns
// the mouse wheel into arrow keys while in the alt buffer (so wheel = scroll,
// and text selection still works).
function enterFullscreen() { out('\x1b[?1049h\x1b[?1007h\x1b[?2004h\x1b[2J\x1b[H'); }
function leaveFullscreen() { out('\x1b[?2004l\x1b[?1007l\x1b[?1049l\x1b[?25h'); }

// Split an ANSI-colored string into physical rows of at most `width` visible
// columns, carrying the color escapes across each break. Keeps row accounting
// exact so the conversation never overflows into the input box.
function wrapAnsi(str, width) {
  const s = String(str);
  if (width < 1) return [s];
  const rows = [];
  let cur = '', w = 0;
  // Stack of currently-open SGR escapes. Each wrapped row re-opens them at its
  // start and closes with [0m at its end, so any row can become the top/bottom
  // of a scrolled window without leaking (or losing) color into its neighbours.
  let active = [];
  for (let i = 0; i < s.length; ) {
    if (s[i] === '\x1b') {
      const m = /^\x1b\[([0-9;]*)m/.exec(s.slice(i));
      if (m) {
        const esc = m[0], codes = m[1];
        cur += esc;
        if (codes === '' || codes === '0') active = [];                       // full reset
        else if (codes === '22') active = active.filter((a) => !/\[[12]m$/.test(a)); // bold/dim off
        else if (codes === '23') active = active.filter((a) => !/\[3m$/.test(a));    // italic off
        else if (codes === '24') active = active.filter((a) => !/\[4m$/.test(a));    // underline off
        else if (codes === '39') active = active.filter((a) => !/\[38;2;/.test(a));  // default fg
        else active.push(esc);
        i += esc.length;
        continue;
      }
    }
    if (w >= width) {
      if (active.length) cur += '\x1b[0m';   // close styles at the row break
      rows.push(cur);
      cur = active.join('');                 // re-open them on the next row
      w = 0;
    }
    cur += s[i]; w++; i++;
  }
  rows.push(cur);
  return rows;
}

function menuMatches() {
  if (!inBuf.startsWith('/') || inBuf.slice(1).includes(' ')) return [];
  const q = inBuf.slice(1).toLowerCase();
  return allSlash().filter((c) => c.name.startsWith(q));
}

// Accept the highlighted slash-command suggestion into the buffer (name + a
// trailing space to type its argument) without sending anything. Used by both
// Tab and Enter while the autocomplete menu is open — only Enter on a bare
// command (no menu left open) actually submits.
function completeMenuSelection() {
  const menu = menuMatches();
  if (!menu.length) return false;
  inBuf = '/' + menu[inMenuIdx % menu.length].name + ' ';
  inCur = inBuf.length;
  inMenuIdx = 0;
  repaint();
  return true;
}

function parseInput(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  // `!commande` = raccourci shell direct (comme Claude Code).
  if (text.startsWith('!') && text.length > 1) {
    return { kind: 'command', name: 'run', arg: text.slice(1).trim(), raw: text };
  }
  // `# note` = ajoute la note à la mémoire projet ZAALIS.md (comme Claude Code).
  if (/^#\s+\S/.test(text)) {
    return { kind: 'command', name: 'remember', arg: text.replace(/^#\s+/, ''), raw: text };
  }
  if (text.startsWith('/')) {
    const [name, ...rest] = text.slice(1).split(/\s+/);
    return { kind: 'command', name, arg: rest.join(' '), raw: text };
  }
  return { kind: 'chat', text, raw: text };
}

function setQueueNotice(text) {
  queueNotice = text;
  if (queueNoticeTimer) clearTimeout(queueNoticeTimer);
  queueNoticeTimer = setTimeout(() => { queueNotice = null; queueNoticeTimer = null; repaint(); }, 1400);
  if (queueNoticeTimer.unref) queueNoticeTimer.unref();
  repaint();
}

function cancelQueuedInput() {
  if (!queuedInput) return false;
  const restore = queuedInput.raw || queuedInput.text || '';
  queuedInput = queuedMessages.shift() || null;
  inBuf = restore + (inBuf ? ' ' + inBuf : '');
  inCur = inBuf.length;
  repaint();
  return true;
}

function appendInputText(text) {
  const clean = String(text || '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z~]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ');
  if (!clean) return;
  inBuf = inBuf.slice(0, inCur) + clean + inBuf.slice(inCur);
  inCur += clean.length;
}

function queueCurrentInput() {
  const ev = parseInput(inBuf);
  if (!ev) return false;
  if (queuedMessages.length >= 19) { setQueueNotice('La file est limitée à 20 messages.'); return false; }
  if (queuedInput) queuedMessages.push(ev);
  else queuedInput = ev;
  inBuf = '';
  inCur = 0;
  inMenuIdx = 0;
  repaint();
  return true;
}

function promptEcho(raw) {
  const text = String(raw || '').trim();
  const flat = text.replace(/\s+/g, ' ');
  const width = Math.max(24, termCols() - 6);
  if (flat.length <= width) return brand('› ') + flat;
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).length || 1;
  return brand('› ') + clipText(flat, width) + '\n' + dim(`  ... prompt replie (${text.length} caracteres, ${lines} lignes)`);
}

function flushBracketPaste() {
  if (!bracketPasteText) return;
  appendInputText(bracketPasteText);
  bracketPasteText = '';
  repaint();
}

function handleBracketPaste(str, key) {
  const raw = String(str || '');
  const startToken = '\x1b[200~';
  const endToken = '\x1b[201~';

  if (!bracketPaste && (key && key.name === 'paste-start')) {
    bracketPaste = true;
    bracketPasteText = '';
    return true;
  }

  if (!bracketPaste && raw.includes(startToken)) {
    bracketPaste = true;
    bracketPasteText = '';
    const afterStart = raw.slice(raw.indexOf(startToken) + startToken.length);
    if (afterStart.includes(endToken)) {
      bracketPasteText += afterStart.slice(0, afterStart.indexOf(endToken));
      bracketPaste = false;
      flushBracketPaste();
    } else {
      bracketPasteText += afterStart;
    }
    return true;
  }

  if (!bracketPaste) return false;

  if (key && key.name === 'paste-end') {
    bracketPaste = false;
    flushBracketPaste();
    return true;
  }

  let chunk = raw;
  if (!chunk && key && (key.name === 'return' || key.name === 'enter')) chunk = ' ';
  if (chunk.includes(endToken)) {
    bracketPasteText += chunk.slice(0, chunk.indexOf(endToken));
    bracketPaste = false;
    flushBracketPaste();
  } else {
    bracketPasteText += chunk;
  }
  return true;
}

function buildPendingDrawer(w) {
  if (!queuedInput) return [];
  const drawerW = Math.max(20, w - 4);
  const inner = drawerW - 2;
  const title = ` En attente · ${1 + queuedMessages.length} `;
  const titleLine = title.length >= inner
    ? title.slice(0, inner)
    : title + '─'.repeat(inner - title.length);
  const prompt = clipText(queuedInput.raw || queuedInput.text || '', Math.max(0, inner - 2));
  return [
    '  ' + dim('╭─' + titleLine + '╮'),
    '  ' + dim('│ ' + prompt.padEnd(Math.max(0, inner - 2), ' ') + ' │'),
  ];
}

// The input block: optional slash menu on top, then the bordered box + status.
function buildFrame() {
  // Span the FULL terminal width, like Claude Code — the box stretches
  // edge-to-edge when the window is maximized. (One col of right gutter avoids
  // the last-column auto-wrap glitch on some terminals.)
  const w = Math.max(24, termCols() - 1);
  const inner = w - 2;
  const promptDisp = brand('›') + ' ';              // visible width 2
  const avail = inner - 1 - 2;
  const start = inCur > avail ? inCur - avail : 0;
  const placeholder = inputMode === 'answering'
    ? 'Reponse en cours...  ·  Echap/Ctrl+C pour arreter'
    : 'Ecrivez votre message...';
  const visibleInput = inBuf.replace(/\s+/g, ' ');
  const view = visibleInput
    ? visibleInput.slice(start, start + avail)
    : dim(clipText(placeholder, Math.max(0, avail)));
  const content = promptDisp + view;
  const inputLine = brand('│') + ' ' + content + ' '.repeat(Math.max(0, inner - 1 - vlen(content))) + brand('│');
  const top = queuedInput
    ? brand('╭─┴' + '─'.repeat(Math.max(0, w - 6)) + '┴─╮')
    : brand('╭' + '─'.repeat(inner) + '╮');
  const bottom = brand('╰' + '─'.repeat(inner) + '╯');

  const perm = currentPermission();
  const left = perm.paint('⏵ ' + perm.label) + dim('  ⇧Tab');
  const right = queueNotice ? dim(queueNotice) : `${currentModelLabel()}  ·  effort ${currentEffort().label}`;
  const gap = Math.max(2, w - vlen(left) - vlen(right));
  const status = left + ' '.repeat(gap) + dim(right);

  const frame = [];
  const menu = menuMatches();
  if (menu.length) {
    inMenuIdx = Math.min(inMenuIdx, menu.length - 1);
    menu.forEach((c, i) => {
      const sel = i === inMenuIdx;
      frame.push((sel ? brand('❯ ') : '  ') + (sel ? bold('/' + c.name) : dim('/' + c.name)) + '   ' + dim(c.desc));
    });
  } else inMenuIdx = 0;
  frame.push(...buildPendingDrawer(w), top, inputLine, bottom, status);

  const inputCol = 2 + 2 + (inCur - start);          // '│ ' + '› ' + offset
  return { frame, inputCol, inputIdx: frame.length - 3 };   // INPUT is 3rd from end
}

// Repaint the whole screen in place from the model — the heart of the renderer.
function repaint() {
  if (!process.stdout.isTTY) return;
  const rows = termRows();
  const cols = Math.max(1, termCols());
  const block = boxActive ? buildFrame() : { frame: [], inputCol: 0, inputIdx: -1 };
  const frame = block.frame;

  // Extra lines that sit just above the box: a scroll-position hint and/or the
  // thinking spinner.
  const extras = [];
  // (scroll hint pushed below, once we know there is hidden history)

  // Flatten the transcript into physical rows.
  let phys = [];
  for (const line of transcript) phys.push(...wrapAnsi(line, cols));

  // Clamp the scroll offset to the real amount of hidden history, then pick the
  // visible window. offset 0 = stuck to the bottom (newest), >0 = scrolled up.
  let blockH = frame.length + (pendingLine != null ? 1 : 0);
  let convoRows = Math.max(0, rows - blockH);
  let maxOff = Math.max(0, phys.length - convoRows);
  if (scrollOffset > maxOff) scrollOffset = maxOff;
  if (scrollOffset < 0) scrollOffset = 0;

  // A one-line hint appears above the box while scrolled up (it costs a row, so
  // recompute the window once we add it).
  if (boxActive && scrollOffset > 0) {
    extras.push(dim('  ▲ historique — ↓ / molette pour revenir en bas'));
    blockH = frame.length + extras.length + (pendingLine != null ? 1 : 0);
    convoRows = Math.max(0, rows - blockH);
    maxOff = Math.max(0, phys.length - convoRows);
    if (scrollOffset > maxOff) scrollOffset = maxOff;
  }
  if (pendingLine != null) extras.push(pendingLine);

  const end = phys.length - scrollOffset;
  const startIdx = Math.max(0, end - convoRows);
  const visible = phys.slice(startIdx, end);

  // Assemble exactly `rows` lines so the box sits flush at the bottom.
  const lines = [];
  for (const l of visible) lines.push(l);
  while (lines.length < convoRows) lines.push('');
  for (const l of extras) lines.push(l);
  for (const l of frame) lines.push(l);

  // Hide the cursor while repainting (no flicker), then park it in the input.
  // Each line starts with [0m so a wrapped/styled neighbour can never bleed its
  // color into the next row.
  let o = '\x1b[?25l\x1b[H' + lines.map((l) => '\x1b[2K\x1b[0m' + l).join('\r\n') + '\x1b[0J';

  // Right-edge scrollbar (minibar): a thumb sized to the visible proportion and
  // positioned by the scroll offset. Shown only when the conversation overflows
  // the viewport. Drawn with absolute moves on the last column so it never
  // disturbs line wrapping or content.
  if (boxActive && phys.length > convoRows && convoRows > 0) {
    const view = convoRows;
    const thumb = Math.max(1, Math.min(view, Math.round((view * view) / phys.length / 2)));
    const frac = maxOff > 0 ? startIdx / maxOff : 1;     // 0 = top of history, 1 = bottom
    const thumbTop = Math.round(frac * (view - thumb));
    for (let r = 0; r < view; r++) {
      const onThumb = r >= thumbTop && r < thumbTop + thumb;
      o += ESC + (r + 1) + ';' + cols + 'H' + (onThumb ? brand('█') : dim('│'));
    }
  }

  if (boxActive && frame.length) {
    const startRow = rows - frame.length + 1;
    o += ESC + (startRow + block.inputIdx) + ';' + (block.inputCol + 1) + 'H';
  }
  o += '\x1b[?25h';
  out(o);
}

// Append output (one or more lines) to the conversation and repaint.
// When the user has scrolled up (followTail=false), keep their current view
// fixed by bumping the offset by the number of physical rows we just added,
// instead of yanking them back to the bottom.
function emit(s) {
  const parts = String(s == null ? '' : s).split('\n');
  if (!followTail) {
    const cols = Math.max(1, termCols());
    let added = 0;
    for (const l of parts) added += wrapAnsi(l, cols).length;
    scrollOffset += added;
  }
  for (const l of parts) transcript.push(l);
  if (transcript.length > 5000) transcript.splice(0, transcript.length - 5000);
  if (followTail) scrollOffset = 0;   // pinned to the bottom: show the newest output
  repaint();
}

function startThinkingAnimation(label = 'réflexion') {
  const frames = ['   ', '.  ', '.. ', '...'];
  let i = 0;
  let curLabel = label;
  const tick = () => { pendingLine = dim(`  ${frames[i % frames.length]} ${curLabel}`); i++; repaint(); };
  tick();
  const timer = setInterval(tick, 280);
  if (timer.unref) timer.unref();
  const stop = () => { clearInterval(timer); pendingLine = null; repaint(); };
  // Live-update the spinner label (used by the streaming agent events) without
  // restarting the animation. Returned function stays callable as before.
  stop.setLabel = (text) => { if (text) { curLabel = text; tick(); } };
  return stop;
}

// Read one line of input with the bottom-pinned box + slash menu. Resolves with
// { kind: 'chat'|'command'|'exit', ... }.
function nextInput(opts = {}) {
  return new Promise((resolve) => {
    if (!opts.preserveBuffer) { inBuf = ''; inCur = 0; }
    inMenuIdx = 0;
    inputMode = 'normal';
    boxActive = true;

    const finish = (result, echo, clearBuffer) => {
      process.stdout.removeListener('resize', onResize);
      process.stdin.removeListener('keypress', onKp);
      if (clearBuffer) { inBuf = ''; inCur = 0; inMenuIdx = 0; }
      boxActive = false;
      if (echo) emit(echo); else repaint();   // the echo flows into the transcript
      resolve(result);
    };

    const onResize = () => repaint();          // just repaint at the new size

    const onKp = (str, key) => {
      if (!key) return;
      if (handleBracketPaste(str, key)) return;
      const menu = menuMatches();
      if (key.ctrl && key.name === 'c') return finish({ kind: 'exit' });
      // Shift+Tab cycles the AI permission level, live (no Enter to validate).
      // (Alt+Tab can't be used — Windows captures it for app switching.)
      if (key.name === 'tab' && key.shift) { cyclePermission(); return repaint(); }
      if (key.name === 'return' || key.name === 'enter') {
        // With the suggestion menu open, Enter only accepts the highlighted
        // command (name + a space to type its argument) — it must not send
        // the command yet. A second Enter, once the menu is gone, submits it.
        if (menu.length) { completeMenuSelection(); return; }
        const ev = parseInput(inBuf);
        if (!ev) return;
        return finish(ev, promptEcho(ev.raw), true);
      }
      if (key.name === 'tab') {
        if (menu.length) { inBuf = '/' + menu[inMenuIdx].name + ' '; inCur = inBuf.length; }
        return repaint();
      }
      // Up/Down navigate the slash menu when it's open, otherwise scroll the
      // conversation history (the mouse wheel arrives here too, via ?1007h).
      if (key.name === 'up') { if (menu.length) { inMenuIdx = (inMenuIdx - 1 + menu.length) % menu.length; repaint(); } else scrollLines(SCROLL_STEP); return; }
      if (key.name === 'down') { if (menu.length) { inMenuIdx = (inMenuIdx + 1) % menu.length; repaint(); } else scrollLines(-SCROLL_STEP); return; }
      if (key.name === 'pageup') { scrollPage(1); return; }
      if (key.name === 'pagedown') { scrollPage(-1); return; }
      if (key.name === 'left') { if (inCur > 0) inCur--; return repaint(); }
      if (key.name === 'right') { if (inCur < inBuf.length) inCur++; return repaint(); }
      if (key.name === 'home') { inCur = 0; return repaint(); }
      if (key.name === 'end') { inCur = inBuf.length; return repaint(); }
      if (key.name === 'backspace') { if (inCur > 0) { inBuf = inBuf.slice(0, inCur - 1) + inBuf.slice(inCur); inCur--; } return repaint(); }
      if (key.name === 'delete') { inBuf = inBuf.slice(0, inCur) + inBuf.slice(inCur + 1); return repaint(); }
      if (key.name === 'escape') { inBuf = ''; inCur = 0; return repaint(); }
      // printable (single char or a paste — special keys already returned above)
      if (str && !key.ctrl && !key.meta && str.charCodeAt(0) >= 0x20) {
        appendInputText(str); return repaint();
      }
    };

    process.stdout.on('resize', onResize);
    process.stdin.on('keypress', onKp);
    repaint();
  });
}

function attachAnswerInput(onAbort) {
  inputMode = 'answering';
  inBuf = '';
  inCur = 0;
  inMenuIdx = 0;
  boxActive = true;
  repaint();
  const onKp = (str, key) => {
    if (!key || decisionActive) return;
    if (handleBracketPaste(str, key)) return;
    const menu = menuMatches();
    if (key.ctrl && key.name === 'c') { onAbort(); return repaint(); }
    if (key.name === 'escape') { onAbort(); return repaint(); }
    if (key.ctrl && key.name === 'x') { cancelQueuedInput(); return; }
    if (key.name === 'tab' && key.shift) { cyclePermission(); return repaint(); }
    if (key.name === 'tab') { if (!completeMenuSelection()) repaint(); return; }
    if (key.name === 'up') { if (menu.length) { inMenuIdx = (inMenuIdx - 1 + menu.length) % menu.length; return repaint(); } scrollLines(SCROLL_STEP); return; }
    if (key.name === 'down') { if (menu.length) { inMenuIdx = (inMenuIdx + 1) % menu.length; return repaint(); } scrollLines(-SCROLL_STEP); return; }
    if (key.name === 'pageup') { scrollPage(1); return; }
    if (key.name === 'pagedown') { scrollPage(-1); return; }
    // Same rule as the main prompt: Enter with the menu open only completes the
    // command name (+ space), it does not queue/send it yet.
    if (key.name === 'return' || key.name === 'enter') { if (!completeMenuSelection()) queueCurrentInput(); return; }
    if (key.name === 'left') { if (inCur > 0) inCur--; return repaint(); }
    if (key.name === 'right') { if (inCur < inBuf.length) inCur++; return repaint(); }
    if (key.name === 'home') { inCur = 0; return repaint(); }
    if (key.name === 'end') { inCur = inBuf.length; return repaint(); }
    if (key.name === 'backspace') { if (inCur > 0) { inBuf = inBuf.slice(0, inCur - 1) + inBuf.slice(inCur); inCur--; } return repaint(); }
    if (key.name === 'delete') { inBuf = inBuf.slice(0, inCur) + inBuf.slice(inCur + 1); return repaint(); }
    // printable (single char or a paste — special keys already returned above)
    if (str && !key.ctrl && !key.meta && str.charCodeAt(0) >= 0x20) {
      appendInputText(str); return repaint();
    }
  };
  process.stdin.on('keypress', onKp);
  return () => {
    process.stdin.removeListener('keypress', onKp);
    inputMode = 'normal';
    inMenuIdx = 0;
    repaint();
  };
}

// Run a modal selector (model / effort picker) on a clean screen: the pinned
// box is suspended, the picker draws itself, then the loop redraws the box.
async function runPicker(fn) {
  boxActive = false;
  out('\x1b[2J\x1b[H');
  await fn();
}

async function repl(opts = {}) {
  const me = await whoAmI();
  const resumedNote = opts.resumed
    ? green('✓ ') + `Session reprise : ${Math.ceil(history.length / 2)} échange(s) précédents rechargés.`
    : null;

  // Non-TTY (piped / redirected): no raw mode, no fancy rendering — plain IO.
  if (!process.stdin.isTTY) {
    console.log('\n' + welcome(me, process.cwd()) + '\n');
    if (resumedNote) console.log(resumedNote);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.on('close', () => process.exit(0));
    for await (const line of rl) {
      const input = line.trim();
      if (!input || input.startsWith('/')) continue;
      const res = await sendChat(input);
      console.log(res.error ? brand('✗ ') + res.error : res.text + '\n');
    }
    return;
  }

  // Enter the alternate screen (no native scrollback) and hand it to the
  // immediate-mode renderer: route ALL console output into the transcript so a
  // repaint always owns the full screen.
  enterFullscreen();
  console.log = (...a) => emit(a.map(String).join(' '));
  emit('\n' + welcome(me, process.cwd()) + '\n');
  if (resumedNote) emit(resumedNote + '\n');

  rawOn();
  const bye = () => { leaveFullscreen(); rawOff(); process.stdout.write(dim('À bientôt.') + '\n'); };
  process.on('exit', () => { leaveFullscreen(); rawOff(); });
  let preserveInput = false;
  for (;;) {
    let ev;
    if (queuedInput) {
      ev = queuedInput;
      queuedInput = queuedMessages.shift() || null;
      repaint();
      emit(promptEcho(ev.raw));
    } else {
      ev = await nextInput({ preserveBuffer: preserveInput });
      preserveInput = false;
    }
    if (ev.kind === 'exit') { bye(); process.exit(0); }
    if (ev.kind === 'command') {
      // Keep the bottom box drawn for the whole command (grep/diff/deep-search/
      // review can take a while) instead of tearing it down at submit time —
      // commands that need a full-screen picker (e.g. /model) already flip
      // boxActive off themselves via runPicker() and it comes back on the next
      // nextInput() call.
      boxActive = true;
      inputMode = 'answering';
      repaint();
      let action;
      try { action = await runSlashCommand(ev, me); }
      catch (error) { emit('✗ ' + error.message); }
      inputMode = 'normal';
      if (action === 'exit') { bye(); process.exit(0); }
      if (!(action && action.chat)) continue;
      ev = { kind: 'chat', text: action.chat, raw: ev.raw };
    }
    // The submitted text is now part of the transcript; while the answer is
    // generated, the live input box is locked and must stay empty.
    inBuf = '';
    inCur = 0;
    inMenuIdx = 0;
    // chat — two blank lines after the user's message so it reads clearly apart
    // from the AI's answer. A fresh turn snaps back to the bottom and follows.
    followTail = true; scrollOffset = 0;
    emit('\n');
    let stopWait = startThinkingAnimation('réflexion (Échap pour arrêter)');
    let liveStart = null, liveRows = 0;
    const hooks = {
      onDelta: delta => {
        if (delta.kind === 'reasoning') {
          lastThinking = delta.text;
          if (stopWait?.setLabel) stopWait.setLabel('réflexion · ' + delta.text.length + ' caractères · /think pour déplier');
          return;
        }
        if (stopWait) { stopWait(); stopWait = null; }
        if (liveStart === null) liveStart = transcript.length;
        const rows = mdRender(delta.text).split('\n');
        transcript.splice(liveStart, liveRows, ...rows);
        liveRows = rows.length;
        if (followTail) scrollOffset = 0;
        repaint();
      },
      stop: () => { if (stopWait) { stopWait(); stopWait = null; } },
      start: () => { if (!stopWait) stopWait = startThinkingAnimation('réflexion (Échap pour arrêter)'); },
      // Live agent events: completed tools/notes are logged permanently, the
      // current activity drives the spinner label.
      onEvent: (event) => {
        const d = describeAgentEvent(event);
        if (d.line) emit(d.line);
        if (d.status && stopWait && stopWait.setLabel) stopWait.setLabel(d.status);
      },
    };
    // Keep the prompt active while the AI is answering: Enter queues one next
    // message, Ctrl+X cancels it, Esc/Ctrl+C abort the current response.
    let aborted = false;
    requests.abort = new AbortController();
    const detachAnswerInput = attachAnswerInput(() => {
      aborted = true;
      try { requests.abort.abort(); } catch { /* already stopped */ }
    });
    let res;
    try { res = await sendChat(ev.text, hooks); }
    catch (e) { res = { error: aborted ? null : (e && e.message ? e.message : String(e)) }; }
    detachAnswerInput();
    requests.abort = null;
    hooks.stop();
    if (aborted) {
      // Keep explicitly queued messages available; cancellation only stops this turn.
      emit(dim('  ⛔ Réponse interrompue.'));
    }
    else if (res.error) console.log(brand('✗ ') + res.error);
    else {
      // The reasoning is shown folded — one dim line; `/think` expands it.
      if (res.thinking) { lastThinking = res.thinking; console.log(dim('  💭 Réflexion — /think pour déplier')); }
      else lastThinking = '';
      if (!res.streamed && res.events && res.events.length) {
        for (const ev of res.events) console.log(dim('  ▸ ' + ev.replace(/\n/g, '\n    ')));
      }
      // The runtime already delivered these fragments; never replay the final answer.
      if (!res.liveText) emit(mdRender(res.text) + '\n');
      else emit('');
    }
    // A fully queued message is handled at the top of the loop; a draft the
    // user was still typing (not yet queued) carries over into the next box.
    preserveInput = !queuedInput && inBuf.length > 0;
  }
}

// ---------------------------------------------------------------------------
// Non-interactive (print) mode
// ---------------------------------------------------------------------------
function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (d) => (data += d));
    process.stdin.on('end', () => resolve(data.trim()));
  });
}

async function oneShot(message) {
  // `zaalis -p "/mcp list"`: a slash command runs here, without the REPL.
  const parsed = /^\/[\w.:-]+/.test(message.trim()) ? parseInput(message) : null;
  if (parsed && parsed.kind === 'command') {
    const action = await runSlashCommand(parsed, null);
    if (!(action && action.chat)) return;
    message = action.chat;
  }
  let wroteText = false;
  const res = await sendChat(message, { onDelta: delta => {
    if (delta.kind === 'text') { process.stdout.write(delta.delta); wroteText = true; }
  } });
  if (res.error) { console.error(res.error); process.exit(1); }
  process.stdout.write((wroteText ? '' : res.text) + '\n');
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
async function connectSubscription(provider) {
  if (!['chatgpt','xai','minimax'].includes(provider)) throw new Error('Usage : /connect chatgpt|xai|minimax');
  const prefix = provider === 'chatgpt' ? '/api/chatgpt/device-' : '/api/subscriptions/' + provider + '/';
  const start = await authed('POST', prefix + 'start', {});
  if (start.status !== 200) throw new Error(start.json?.error || 'Connexion impossible');
  const flow = start.json;
  let cancelled = false;
  const wasRaw = process.stdin.isRaw;
  const cancel = (str,key) => { if (key?.ctrl && key.name === 'c' || key?.name === 'escape') cancelled = true; };
  if(process.stdin.isTTY) { rawOn(); process.stdin.on('keypress',cancel); }
  console.log('Ouvre ' + flow.verificationUrl + '\nCode : ' + flow.userCode);
  try {
    while (Date.now() < flow.expiresAt && !cancelled) {
      await new Promise(resolve => setTimeout(resolve, Math.max(1000, (flow.interval || 5) * 1000)));
      const poll = await authed('POST', prefix + 'poll', {flowId:flow.flowId});
      if (poll.status !== 200) throw new Error(poll.json?.error || 'Connexion refusée');
      if (poll.json.status === 'connected') { console.log('✓ Abonnement connecté. Choisis-le avec /model.'); return; }
      if (poll.json.status === 'expired') break;
    }
    throw new Error(cancelled ? 'Connexion annulée.' : 'Connexion expirée.');
  } finally {
    process.stdin.removeListener('keypress',cancel); if(!wasRaw) rawOff();
    if (provider !== 'chatgpt') await authed('DELETE', '/api/subscriptions/' + provider + '/flows/' + encodeURIComponent(flow.flowId)).catch(()=>{});
  }
}
async function experienceCommand(arg = '') {
  const [action, id] = arg.trim().split(/\s+/);
  if (action === 'on' || action === 'off') {
    await apiPost('/api/memory', {root:projectRoot(),action:'settings',settings:{enabled:action==='on'}});
    console.log('Mémoire ' + (action==='on'?'activée':'désactivée')); return;
  }
  if (action === 'delete') { await apiPost('/api/memory',{root:projectRoot(),action:'delete',id}); console.log('Fiche supprimée.'); return; }
  let offset = 0;
  do {
    const d = await apiGet('/api/memory?root='+encodeURIComponent(projectRoot())+'&offset='+offset+'&q='+encodeURIComponent(arg==='list'?'':arg));
    if (!offset) console.log('Mémoire : '+(d.settings.enabled?'activée':'désactivée')+' · '+d.total+' fiche(s)');
    for (const r of d.records) printBlock(r.id+' · '+r.status+' · '+r.problem,r.summary);
    offset += 50; if (offset >= d.total) break;
  } while (true); // eslint-disable-line no-constant-condition
}
async function terminalDecision(event) {
  if (event.type === 'clarification_required') {
    const answers = {};
    const wasBoxActive = boxActive;
    decisionActive = true; boxActive = false;
    try {
      if (process.stdin.isTTY) for (const question of event.questions || []) {
        const options = Array.isArray(question.options) ? question.options : [];
        const items = options.map(option => ({ label: option.label, hint: option.description }));
        if (question.allow_free_text !== false) items.push({ label: 'Réponse libre' });
        items.push({ label: 'Ignorer cette question' });
        const selected = await rawSelect({ title: question.prompt, items });
        if (selected >= 0 && selected < options.length) answers[question.id] = options[selected].label;
        else if (selected === options.length && question.allow_free_text !== false) {
          rawOff();
          try { answers[question.id] = (await prompt('Réponse : ')).trim(); }
          finally { rawOn(); }
        }
      }
      const response = await authed('POST', '/api/rust-core/decision', { sessionId: event.sessionId, requestId: event.requestId, kind: 'clarification', answers });
      if (response.status !== 200) throw new Error(response.json?.error || 'Clarification refusée');
    } finally { decisionActive = false; boxActive = wasBoxActive; repaint(); }
    return;
  }
  let allow = false, scope = 'once';
  const kind = event.type === 'permission_required' ? 'permission' : event.type === 'plan_required' ? 'plan' : 'budget';
  if (process.stdin.isTTY) {
    if (inputMode === 'answering') {
      decisionActive = true; boxActive = false;
      const chosen = await rawSelect({title:event.summary || event.content || 'Le budget est atteint. Continuer ?',items:[{label:'Refuser'},...(event.sessionGrant ? [{label:'Toujours autoriser pour cette session'}] : []),{label:'Autoriser une fois'}]});
      allow = chosen >= 1; if (event.sessionGrant && chosen === 1) scope = 'session'; decisionActive = false; boxActive = true; repaint();
    } else allow = /^o(ui)?$/i.test((await prompt((event.summary || event.content || 'Prolonger le budget ?')+' [o/n] ')).trim());
  }
  const r = await authed('POST','/api/rust-core/decision',{sessionId:event.sessionId,requestId:event.requestId,kind,allow,scope,stop:!allow});
  if(r.status!==200) throw new Error(r.json?.error || 'Décision refusée');
}

async function main() {
  // `zaalis -c` / `--continue` reprend la dernière conversation de ce dossier
  // (comme `claude --continue`). Le flag est retiré du reste des arguments.
  const rawArgv = process.argv.slice(2);
  const continueSession = rawArgv.includes('-c') || rawArgv.includes('--continue');
  const argv = rawArgv.filter((a) => a !== '-c' && a !== '--continue');
  const cmd = argv[0];

  // Sub-commands that don't need a started chat session up front.
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') { console.log(`zaalis v${VERSION}`); return; }
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log([
      bold(`zaalis v${VERSION}`) + ' — CLI',
      '',
      'Usage :',
      '  zaalis                 ouvrir le CLI interactif (REPL)',
      '  zaalis "<message>"     réponse unique (non-interactif)',
      '  echo "..." | zaalis    lire le message sur stdin',
      '  zaalis -p "<message>"  idem (mode print, comme claude -p)',
      '  zaalis -c              reprendre la dernière session de ce dossier',
      '  zaalis sessions [mot]  conversations IDE et CLI partagées',
      '  zaalis resume <id>     reprendre une conversation',
      '  zaalis fork [titre]    forker la conversation active',
      '  zaalis rename <titre>  renommer la conversation active',
      '  zaalis archive [off]   archiver ou restaurer la conversation',
      '  zaalis delete <id>     supprimer la conversation active',
      '  zaalis tools [mot]     chercher / describe <nom>',
      '  zaalis tasks [...]     gérer les tâches partagées',
      '  zaalis models          lister les modèles',
      '  zaalis pull <modèle>   télécharger un modèle (Ollama/GGUF)',
      '  zaalis connect <chatgpt|xai|minimax>  connecter un abonnement',
      '  zaalis memory [on|off|delete <id>]    mémoire des corrections',
      '  zaalis knowledge [list|add <note>|delete <id>]  mémoire générale',
      '  zaalis login           se connecter (compte zaalis)',
      '  zaalis logout          se déconnecter',
      '  zaalis serve           démarrer uniquement le serveur',
      '  zaalis ide             ouvrir l’IDE graphique',
      '  zaalis version         version',
    ].join('\n'));
    return;
  }

  if (cmd === 'serve') {
    const ok = await ensureServer();
    console.log(ok ? green('✓ ') + `Serveur prêt sur ${BASE}` : brand('✗ ') + 'Le serveur n’a pas démarré.');
    return;
  }

  if (cmd === 'ide') {
    if (process.platform !== 'win32') {
      const executable = process.platform === 'darwin' ? 'open' : (process.env.ZAALIS_SHELL_EXE || 'zaalis-ide');
      const child = spawn(executable, process.platform === 'darwin' ? ['-a', 'zaalis IDE'] : [], { detached: true, stdio: 'ignore' });
      child.on('error', error => console.error(error.message)); child.unref(); return;
    }
    // The GUI is {app}\zaalis.exe (parent of {app}\bin). Never relaunch the CLI
    // itself, which is also named zaalis.exe inside bin.
    const self = process.execPath.toLowerCase();
    const exe = [path.join(APP_DIR, '..', 'zaalis.exe'), path.join(APP_DIR, 'zaalis.exe')]
      .find((p) => { try { return fs.existsSync(p) && p.toLowerCase() !== self; } catch { return false; } });
    if (exe) spawn(exe, [], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
    else console.log(brand('✗ ') + 'zaalis.exe (IDE) introuvable.');
    return;
  }

  // Everything below needs a running, authenticated server.
  if (!(await ensureServer())) { console.error(brand('✗ ') + 'Impossible de joindre le serveur zaalis.'); process.exit(1); }

  if (cmd === 'login') { process.exit((await login({ register: argv.includes('--register') })) ? 0 : 1); }
  if (cmd === 'logout') { await request('POST', '/api/auth/logout'); for (const key of Object.keys(session)) delete session[key]; saveSession(session); console.log(green('✓ ') + 'Déconnecté.'); return; }

  // Work out whether this is a one-shot or the interactive REPL.
  const lifecycleCommands = ['sessions','resume','fork','rename','archive','delete'];
  const extraNames = extraCommands.specs.map((c) => c.name);
  const subcommand = ['models','pull','connect','memory','knowledge','tools','tasks',...lifecycleCommands,...extraNames].includes(cmd);
  let message = '';
  if (cmd === '-p' || cmd === '--print') message = argv.slice(1).join(' ');
  else if (cmd && !cmd.startsWith('-') && !subcommand) message = argv.join(' ');
  if (!message && !subcommand && !process.stdin.isTTY) message = await readStdin();

  const interactive = !message && !subcommand && process.stdin.isTTY;

  // The interactive REPL drives the TTY in raw mode itself, so we must NOT have
  // a readline interface open in parallel (it would steal/echo keystrokes).
  // Login (if needed) uses a temporary readline that is fully closed first.
  void interactive;

  if (!(await ensureAuth())) process.exit(1);
  if (session.model?.startsWith('compat:') && session.submodel) {
    await loadEfforts(session.model, session.submodel).catch(() => {});
  }

  if (cmd === 'connect') { await connectSubscription(argv[1]); return; }
  if (cmd === 'memory') { await experienceCommand(argv.slice(1).join(' ')); return; }
  if (lifecycleCommands.includes(cmd)) {
    if (cmd !== 'sessions') await restoreConversation();
    await conversationCommand(cmd, argv.slice(1).join(' '));
    if (cmd === 'resume' && process.stdin.isTTY) await repl({ resumed: conversationController.active });
    return;
  }
  if (['tools','tasks','knowledge'].includes(cmd)) { printBlock(cmd, JSON.stringify(await workspaceCommand(cmd, argv.slice(1).join(' '), { request: authed, root: projectRoot(), model: session.model, submodel: session.submodel }), null, 2)); return; }
  if (extraNames.includes(cmd)) {
    try { await extraCommands.run(cmd, argv.slice(1).join(' '), { history, permission: currentPermission().id, oneShot: true }); }
    catch (error) { console.error(brand('✗ ') + error.message); process.exit(1); }
    return;
  }
  if (cmd === 'models') { await listModels(); return; }
  if (cmd === 'pull') {
    const name = argv.slice(1).join(' ');
    if (!name) { console.error('Usage: zaalis pull <modèle>'); process.exit(1); }
    console.log(dim(`Téléchargement de ${name}…`));
    try {
      const r = await streamModelPull(`/api/ollama-pull?name=${encodeURIComponent(name)}`);
      if (r.ok) console.log(green('✓ ') + 'Terminé.');
      else console.log(brand('✗ ') + 'Échec : ' + (r.error || 'erreur inconnue'));
    } catch (e) {
      console.log(brand('✗ ') + 'Échec : ' + ((e && e.message) || e));
    }
    return;
  }

  if (message) { if (continueSession) await restoreConversation(); await oneShot(message); return; }

  // Otherwise: interactive REPL (optionally resuming the last conversation).
  let resumed = null;
  if (continueSession) resumed = await restoreConversation();
  await repl({ resumed });
}

main().catch((e) => { try { leaveFullscreen(); } catch { /* the terminal is already gone */ } console.error(brand('✗ ') + (e && e.message ? e.message : String(e))); process.exit(1); });
