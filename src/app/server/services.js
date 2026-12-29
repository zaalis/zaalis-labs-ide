// @ts-check
'use strict';

// Long-lived services shared by the routes.

const path = require('path');
const crypto = require('crypto');
const { AutomationManager } = require('../../runtime/automation-manager');
const { createWindowsComputerAction } = require('../../runtime/windows-computer');
const { TerminalManager } = require('../../runtime/terminal-manager');
const { RustAgentBridge } = require('../../agent/rust-agent-bridge');
const { SkillsStore } = require('../../agent/skills-store');
const { CommandsStore } = require('../../agent/commands-store');
const { FileCheckpoints } = require('../../agent/file-checkpoints');
const { McpOAuth } = require('../../agent/mcp-oauth');
const { ConversationStore } = require('../../services/conversation-store');
const { ConversationEvents } = require('../../services/conversation-events');
const { MemoryStore } = require('../../services/memory-store');
const { TaskService } = require('../../services/task-service');
const { runAgentRequest } = require('../../services/agent-request');

const { APP_DIR, DATA_DIR, PORT } = require('./environment');
const { decryptSecret, encryptSecret, loadUsers, saveUsers, storage } = require('./accounts');

const workspaceTokens = new Map();
// Le pont de contrôle du bureau tourne dans ce processus (WPF + PowerShell).
// L'overlay affiche un bouton « Arrêter le travail » qui rappelle le serveur sur
// /api/automation/stop-bridge : il s'authentifie avec ce secret tiré au lancement,
// jamais avec la session de l'utilisateur.
const COMPUTER_STOP_SECRET = (process.platform === 'darwin' && process.env.ZAALIS_COMPUTER_BRIDGE_SECRET) || crypto.randomBytes(32).toString('hex');
const desktopOptions = process.platform === 'darwin'
  ? { bridgeUrl: process.env.ZAALIS_COMPUTER_BRIDGE_URL || '', bridgeSecret: COMPUTER_STOP_SECRET }
  : { actionHandler: process.platform === 'linux' ? require('../../runtime/linux-computer-control').createLinuxComputerAction({ port: PORT, secret: COMPUTER_STOP_SECRET }) : createWindowsComputerAction({ port: PORT, secret: COMPUTER_STOP_SECRET }), findsElements: process.platform === 'win32' };
const automationManager = new AutomationManager(desktopOptions);
const computerRuns = new Map();
const terminalManager = new TerminalManager();
const skillsStore = new SkillsStore(DATA_DIR);
const commandsStore = new CommandsStore(DATA_DIR);
const fileCheckpoints = new FileCheckpoints(DATA_DIR);
// OAuth tokens of remote MCP servers live, encrypted, in the server's entry.
const mcpOAuth = new McpOAuth({
  persist(userId, serverId, record) {
    const users = loadUsers(), user = users.find((u) => u.id === userId);
    const entry = user && (user.mcpServers || []).find((server) => server && server.id === serverId);
    if (!entry) throw Object.assign(new Error('Serveur MCP introuvable : enregistrez-le avant de vous connecter.'), { status: 404 });
    if (record) entry.oauth = encryptSecret(JSON.stringify(record)); else delete entry.oauth;
    saveUsers(users);
  },
  read(userId, serverId) {
    const user = loadUsers().find((u) => u.id === userId);
    const entry = user && (user.mcpServers || []).find((server) => server && server.id === serverId);
    if (!entry || !entry.oauth) return null;
    try { return JSON.parse(decryptSecret(entry.oauth)); } catch { return null; }
  },
});
const MCP_OAUTH_REDIRECT = `http://127.0.0.1:${PORT}/api/mcp-oauth/callback`;
const { VmManager } = require('../../laboratory/vm-manager');
const vmManager = new VmManager({ appDir: APP_DIR, dataDir: DATA_DIR });
const { PentestStore } = require('../../pentest/findings');
const { PentestTools } = require('../../pentest/tools');
const pentestStore = new PentestStore(DATA_DIR);
const pentestTools = new PentestTools({ dataDir: DATA_DIR });
const { Laboratory } = require('../../laboratory/laboratory');
const laboratory = new Laboratory({ dataDir: DATA_DIR, vm: vmManager, terminals: terminalManager });
const { MacBuildManager } = require('../../mac-build/manager');
const macBuilds = new MacBuildManager({ directory: path.join(DATA_DIR, 'mac-build') });
const { CorrectionMemory } = require('../../agent/correction-memory');
const correctionMemory = new CorrectionMemory(DATA_DIR);
const conversationStore = new ConversationStore({ storage });
const conversationEvents = new ConversationEvents(path.join(DATA_DIR, 'conversation-events'));
const generalMemory = new MemoryStore(path.join(DATA_DIR, 'memory'));
const taskService = new TaskService({ directory: path.join(DATA_DIR, 'tasks'), run: async (userId, task, onEvent, signal) => {
  const user = loadUsers().find(item => item.id === userId);
  let conversation;
  if (task.conversationId) conversation = conversationStore.find(userId, task.conversationId, 'chat');
  else {
    conversation = conversationStore.create(userId, { title: task.title, root: task.root, model: task.model, submodel: task.submodel, source: 'task' });
    taskService.mutate(userId, task.id, current => { current.conversationId = conversation.id; });
  }
  return runAgentRequest(require('./agent-chat').rustAgentHttp, user, { message: task.prompt, root: task.root, model: task.model,
    submodel: task.submodel, permissionMode: task.permissionMode, kind: 'chat', conversationId: conversation.id,
    sessionId: conversation.sessionId, history: conversation.apiHistory || [], signal }, onEvent);
} });
const rustAgentBridge = new RustAgentBridge({
  baseDir: APP_DIR,
  dataDir: DATA_DIR,
  memory: correctionMemory, laboratory,
  enabled: !/^(0|false|off)$/i.test(String(process.env.ZAALIS_RUST_CORE || 'on')),
});
conversationStore.recoverInterrupted();
const { GitHubIntegration } = require('../../integrations/github-integration');
const { GitHubBrowserAuth } = require('../../integrations/github-browser-auth');
const { MessengerIntegrations } = require('../../integrations/messenger-integrations');
const githubBrowserAuth = new GitHubBrowserAuth({ appDir: APP_DIR, dataDir: DATA_DIR });
const githubIntegration = new GitHubIntegration({ loadUsers, saveUsers, encrypt: encryptSecret, decrypt: decryptSecret, browserAuth: githubBrowserAuth });
const { MessengerContinuation } = require('../../integrations/messenger-continuation');
const continuation = new MessengerContinuation({ store: conversationStore, run: async (id, input, onEvent) => {
  const { EventEmitter } = require('node:events');
  const req = /** @type {any} */ (new EventEmitter());
  Object.assign(req, { user: loadUsers().find(u => u.id === id), body: { ...input, stream: true }, headers: {}, messengerContinuation: true });
  // A subsequent IDE permission change also applies when continuing by phone.
  req.body.permissionMode = req.user.permissionMode || input.permissionMode || 'supervised';
  if (input.team) req.body.team = input.team.map(agent => ({ ...agent, permissions: { ...agent.permissions,
    mode: agent.role?.mutating === false ? 'read-only' : req.body.permissionMode } }));
  const res = /** @type {any} */ (new EventEmitter()); let result = /** @type {any} */ (null); let failure;
  Object.assign(res, { status: () => res, setHeader: () => {}, flushHeaders: () => {},
    write: line => { if (!line.trim()) return; const event = JSON.parse(line); if (event.type === 'done') result = event.result; else if (event.type === 'error') failure = event.error; else onEvent?.(event); },
    end: () => { res.writableEnded = true; }, json: value => { result = value; } });
  const abort = () => req.emit('aborted');
  input.signal?.addEventListener('abort', abort, { once: true });
  try { if (input.signal?.aborted) throw Error('Tour interrompu.'); await require('./agent-chat').rustAgentHttp(req, res); if (failure || result?.error) throw Error(failure || result.error); return result; }
  finally { input.signal?.removeEventListener('abort', abort); }
} });
const messengers = new MessengerIntegrations({ loadUsers, saveUsers, encrypt: encryptSecret, decrypt: decryptSecret,
  appDir: APP_DIR, dataDir: DATA_DIR, continuation, decide: (id, body) => rustAgentBridge.decide(id, body) });

module.exports = {
  COMPUTER_STOP_SECRET, MCP_OAUTH_REDIRECT, automationManager, commandsStore, computerRuns, continuation, conversationEvents,
  conversationStore, correctionMemory, fileCheckpoints, generalMemory, githubBrowserAuth, githubIntegration, laboratory, macBuilds,
  mcpOAuth, messengers, pentestStore, pentestTools, rustAgentBridge, skillsStore, taskService, terminalManager, vmManager,
  workspaceTokens,
};
