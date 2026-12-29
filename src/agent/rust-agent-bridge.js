'use strict';

// Thin JSON-RPC client for zaalis-agentd. It contains no provider/tool/agent
// logic: HTTP is only an adapter for the existing WebView while the Rust core
// owns sessions, permissions, streaming and orchestration.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const mcpRegistry = require('./mcp-registry');
const { SkillsStore } = require('./skills-store');
// Noms de méthodes et étiquettes d'événements générés depuis
// rust/crates/zaalis-protocol.  Les retaper ici serait le bug silencieux
// classique : le cœur émet un événement que personne ne rend, sans erreur.
const { METHODS, EVENTS } = require('../../interface/script/protocol.generated');

const SESSION_EVENT = 'session.event';

function findAgentd(baseDir) {
  const exe = process.platform === 'win32' ? 'zaalis-agentd.exe' : 'zaalis-agentd';
  const candidates = [
    process.env.ZAALIS_AGENTD_PATH,
    // Packaged layout: the installer places the daemon beside
    // zaalis-server.exe. In development the native/dist and Cargo paths below
    // remain convenient fallbacks.
    path.join(baseDir, exe),
    path.join(baseDir, 'native', 'dist', exe),
    path.join(baseDir, 'native', process.platform === 'darwin' ? `dist-macos-${process.arch}-server` : 'dist-linux-server', exe),
    path.join(baseDir, 'rust', 'target', 'release', exe),
    path.join(baseDir, 'rust', 'target', 'debug', exe),
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || '';
}

// A connected MCP server can come with a Skill: the one line that tells the
// model the server exists, and the instructions it loads on demand. They are
// written where the core reads user Skills. Only folders this bridge created
// (marked below) are ever replaced or removed.
const MANAGED_SKILL_MARKER = '.zaalis-managed';

// Tool calls to a local program (a render, a long script) outlast the 15 s the
// runtime grants by default; this is the most its configuration accepts.
const STDIO_MCP_TIMEOUT_MS = 600000;
const HTTP_MCP_TIMEOUT_MS = 180000;

// One `servers` entry of the runtime's mcp.json, or null when the server
// cannot be started. Secrets never enter the file: the token and the values of
// a stdio server's environment travel in `extensionEnv` and the file only
// names the variable to read. The runtime rejects the whole file on a single
// bad entry, so a program that is missing or cannot be resolved is left out.
function runtimeMcpEntry(source, index, extensionEnv) {
  const common = {
    ...(source.name ? { name: String(source.name) } : {}),
    allow: Array.isArray(source.allow) ? source.allow : [], deny: Array.isArray(source.deny) ? source.deny : [],
  };
  if (mcpRegistry.transportOf(source) !== 'stdio') {
    if (!mcpRegistry.parseEndpoint(source.endpoint)) return null;
    const tokenName = `ZAALIS_MCP_TOKEN_${index}`;
    if (source.token) extensionEnv[tokenName] = String(source.token);
    // A server whose calls run long (a render) says so. The 15 s the runtime
    // grants by itself are too short for a search or a query on a remote server.
    const timeout = { timeout_ms: Number(source.timeoutMs) > 0 ? Math.min(Math.round(Number(source.timeoutMs)), 3600000) : HTTP_MCP_TIMEOUT_MS };
    return { transport: 'streamable_http', endpoint: String(source.endpoint || ''), ...(source.token ? { oauth_env: tokenName } : {}), ...timeout, ...common };
  }
  let executable = mcpRegistry.resolveCommand(source.command);
  try { executable = executable && fs.realpathSync.native(executable); } catch { executable = ''; }
  const args = Array.isArray(source.args) ? source.args.map(String) : [];
  if (!executable || args.length > 64) return null;
  const envFrom = {};
  for (const [position, [name, value]] of Object.entries(source.env && typeof source.env === 'object' ? source.env : {}).entries()) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) || position >= 64) continue;
    const holder = `ZAALIS_MCP_ENV_${index}_${position}`;
    extensionEnv[holder] = String(value == null ? '' : value);
    envFrom[name] = holder;
  }
  return { transport: 'stdio', executable, args, env_from: envFrom, timeout_ms: STDIO_MCP_TIMEOUT_MS, ...common };
}
function syncManagedSkills(configDir, skills) {
  const root = path.join(configDir, 'skills');
  const wanted = new Map();
  for (const skill of skills || []) {
    const name = String(skill && skill.name || '');
    if (/^[A-Za-z0-9_.-]{1,80}$/.test(name) && typeof skill.instructions === 'string') wanted.set(name, skill.instructions);
  }
  let existing = [];
  try { existing = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { /* missing or unreadable: skipped */ }
  for (const name of existing) {
    const dir = path.join(root, name);
    if (!wanted.has(name) && fs.existsSync(path.join(dir, MANAGED_SKILL_MARKER))) fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const [name, instructions] of wanted) {
    const dir = path.join(root, name);
    if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, MANAGED_SKILL_MARKER))) continue;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, MANAGED_SKILL_MARKER), '');
    fs.writeFileSync(path.join(dir, 'SKILL.md'), instructions.replace(/\r\n?/g, '\n'), 'utf8');
  }
}

// How long a stopped turn may take to confirm before its conversation is freed.
const ABORT_GRACE_MS = 15000;

class AgentdClient {
  constructor({ executable, dataDir, configDir, keys, extensionEnv, runtimeConfig }) {
    const env = { ...process.env, ...(extensionEnv || {}), ZAALIS_AGENTD_DATA_DIR: dataDir, ZAALIS_USER_CONFIG_DIR: configDir };
    if (runtimeConfig && runtimeConfig.ollamaUrl) env.ZAALIS_OLLAMA_URL = String(runtimeConfig.ollamaUrl);
    if (runtimeConfig && runtimeConfig.ggufUrl) env.ZAALIS_GGUF_URL = String(runtimeConfig.ggufUrl);
    if (runtimeConfig && runtimeConfig.computerEndpoint) env.ZAALIS_COMPUTER_ENDPOINT = String(runtimeConfig.computerEndpoint);
    if (runtimeConfig && runtimeConfig.computerToken) env.ZAALIS_COMPUTER_TOKEN = String(runtimeConfig.computerToken);
    // Integrated browser (desktop only): endpoint of the Rust `browser` tool.
    if (runtimeConfig && runtimeConfig.browserEndpoint) env.ZAALIS_BROWSER_ENDPOINT = String(runtimeConfig.browserEndpoint);
    if (runtimeConfig && runtimeConfig.browserToken) env.ZAALIS_BROWSER_TOOL_TOKEN = String(runtimeConfig.browserToken);
    if (runtimeConfig && runtimeConfig.workspaceEndpoint) env.ZAALIS_WORKSPACE_ENDPOINT = String(runtimeConfig.workspaceEndpoint);
    if (runtimeConfig && runtimeConfig.workspaceToken) env.ZAALIS_WORKSPACE_TOKEN = String(runtimeConfig.workspaceToken);
    env.ZAALIS_MAC_BUILD = runtimeConfig?.macBuild ? '1' : '0';
    env.ZAALIS_IMAGES = runtimeConfig?.images ? '1' : '0';
    env.ZAALIS_GITHUB_READ_ONLY = runtimeConfig?.githubReadOnly ? '1' : '0';
    if (runtimeConfig && runtimeConfig.githubToken) env.ZAALIS_GITHUB_TOKEN = String(runtimeConfig.githubToken);
    else delete env.ZAALIS_GITHUB_TOKEN;
    const names = {
      openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', google: 'GEMINI_API_KEY',
      grok: 'XAI_API_KEY', mistral: 'MISTRAL_API_KEY', moonshot: 'MOONSHOT_API_KEY'
    };
    for (const [name, variable] of Object.entries(names)) {
      if (keys && keys[name]) env[variable] = String(keys[name]);
    }
    // OpenAI-compatible endpoints configured in zaalis: the list names each
    // key's variable, the keys themselves travel one per variable.
    const compat = [];
    for (const [index, endpoint] of ((runtimeConfig && runtimeConfig.compatEndpoints) || []).entries()) {
      if (!endpoint || !endpoint.id || !endpoint.base_url) continue;
      const entry = { id: String(endpoint.id), base_url: String(endpoint.base_url) };
      if (endpoint.key) {
        entry.key_env = `ZAALIS_COMPAT_KEY_${index}`;
        env[entry.key_env] = String(endpoint.key);
      }
      compat.push(entry);
    }
    if (compat.length) env.ZAALIS_COMPAT_ENDPOINTS = JSON.stringify(compat);
    this.child = spawn(executable, ['--stdio'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.eventListeners = new Set();
    this.closeListeners = new Set();
    // Turns being prepared or running: a retired core stops after the last one.
    this.turns = 0;
    this.retired = false;
    this.buffer = '';
    this.closed = false;
    this.closeError = null;
    this.stderr = '';
    this.exitPromise = new Promise((resolve) => { this._resolveExit = resolve; });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this._consume(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-4000); });
    this.child.on('error', (error) => this._close(error));
    // Without a listener, a write to a core that just stopped raises an
    // unhandled 'error' event, which takes the whole server down with it.
    this.child.stdin.on('error', (error) => this._close(new Error(`agentd ne répond plus (${error.code || error.message})`)));
    this.child.on('exit', (code) => { this._close(new Error(`agentd arrete (${code})${this.stderr ? `: ${this.stderr.trim()}` : ''}`)); this._resolveExit(); });
  }

  _consume(chunk) {
    this.buffer += chunk;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && (message.result !== undefined || message.error)) {
        const pending = this.pending.get(String(message.id));
        if (!pending) continue;
        this.pending.delete(String(message.id));
        if (message.error) {
          const error = new Error(message.error.message || 'Erreur agentd');
          error.code = message.error.code;
          error.data = message.error.data;
          error.status = message.error.code === -32602 || message.error.code === -32600 ? 400
            : message.error.code === -32601 ? 404 : 500;
          pending.reject(error);
        } else pending.resolve(message.result);
      } else if (message.method === SESSION_EVENT && message.params && message.params.session_id) {
        const listeners = this.listeners.get(String(message.params.session_id));
        if (listeners) for (const listener of [...listeners]) listener(message.params);
        if (this.eventListeners) for (const listener of [...this.eventListeners]) listener(message.params);
      }
    }
  }

  _close(error) {
    if (this.closed) return;
    this.closed = true;
    const err = error instanceof Error ? error : new Error(String(error || 'agentd indisponible'));
    this.closeError = err;
    for (const pending of this.pending.values()) pending.reject(err);
    this.pending.clear();
    if (this.listeners) {
      for (const [sessionId, listeners] of [...this.listeners.entries()]) {
        const frame = { session_id: sessionId, type: EVENTS.SESSION_ERROR, code: 'daemon_closed', message: err.message };
        for (const listener of [...listeners]) {
          try { listener(frame); } catch { /* a listener must not break the others */ }
        }
      }
    }
    if (this.closeListeners) {
      for (const listener of [...this.closeListeners]) {
        try { listener(err); } catch { /* a listener must not break the others */ }
      }
      this.closeListeners.clear();
    }
    if (this.eventListeners) this.eventListeners.clear();
  }

  request(method, params) {
    if (this.closed) return Promise.reject(new Error('agentd indisponible'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(String(id), { resolve, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', (error) => {
        if (!error) return;
        this.pending.delete(String(id));
        reject(error);
      });
    });
  }

  onSession(sessionId, listener) {
    const key = String(sessionId);
    const set = this.listeners.get(key) || new Set();
    set.add(listener);
    this.listeners.set(key, set);
    return () => { set.delete(listener); if (!set.size) this.listeners.delete(key); };
  }

  onEvent(listener) {
    if (!this.eventListeners) this.eventListeners = new Set();
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  onClose(listener) {
    if (this.closed) {
      try { listener(this.closeError || new Error('agentd indisponible')); } catch { /* a listener must not break the others */ }
      return () => {};
    }
    if (!this.closeListeners) this.closeListeners = new Set();
    this.closeListeners.add(listener);
    return () => { this.closeListeners.delete(listener); };
  }

  hold() { this.turns += 1; }
  release() {
    this.turns = Math.max(0, this.turns - 1);
    if (this.retired && !this.turns) this.stop();
  }
  // Replaced by a core with other settings: the answers under way go to their end.
  retire() {
    this.retired = true;
    if (!this.turns) this.stop();
  }

  stop() { try { this.child.kill(); } catch { /* already stopped */ } return this.exitPromise; }
}

class RustAgentBridge {
  constructor({ baseDir, dataDir, enabled = true, memory, laboratory }) {
    this.memory = memory;
    this.laboratory = laboratory;
    this.baseDir = baseDir;
    this.dataDir = dataDir;
    this.enabled = !!enabled;
    this.executable = findAgentd(baseDir);
    this.clients = new Map();
    this.sessions = new Map();
    // Daemon sessions outlive a turn, and so do their background processes
    // (builds, dev servers). Remembered so the activity pane can list and stop them.
    this.knownSessions = new Map();
    this.skillRevisions = new Map();
    this.sessionMemories = new Map();
  }

  status() { return { enabled: this.enabled, available: !!this.executable, executable: this.executable ? path.basename(this.executable) : '' }; }

  _client(userId, keys, mcpServers, runtimeConfig) {
    if (!this.enabled) throw Object.assign(new Error('Core Rust desactive.'), { status: 404 });
    if (!this.executable) throw Object.assign(new Error('Binaire zaalis-agentd introuvable.'), { status: 503 });
    const rc = runtimeConfig && typeof runtimeConfig === 'object' ? runtimeConfig : {};
    const staticRuntimeConfig = {
      ollamaUrl: rc.ollamaUrl || '',
      ggufUrl: rc.ggufUrl || '',
      compatEndpoints: Array.isArray(rc.compatEndpoints) ? rc.compatEndpoints : [],
      workspaceEndpoint: rc.workspaceEndpoint || '',
      workspaceToken: rc.workspaceToken || '',
      macBuild: rc.macBuild === true,
      images: rc.images === true,
      computerEndpoint: rc.computerEndpoint || '',
      computerToken: rc.computerToken || '',
      browserEndpoint: rc.browserEndpoint || '',
      browserToken: rc.browserToken || '',
      hasGithubToken: Boolean(rc.githubToken),
    };
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({
      keys: keys || {},
      mcpServers: mcpServers || [],
      runtimeConfig: staticRuntimeConfig,
    })).digest('hex');
    const criticalFingerprint = crypto.createHash('sha256').update(JSON.stringify({
      keys: keys || {},
      compatEndpoints: staticRuntimeConfig.compatEndpoints,
    })).digest('hex');
    const existing = this.clients.get(userId);
    if (existing && !existing.client.closed) {
      if (existing.fingerprint === fingerprint) return existing.client;
      const hasActiveTurns = existing.client.turns > 0 || [...this.sessions.values()].some((entry) => entry.client === existing.client);
      if (hasActiveTurns && existing.criticalFingerprint === criticalFingerprint) return existing.client;
      if (existing.client.retire) existing.client.retire(); else existing.client.stop();
    }
    const userDir = path.join(this.dataDir, 'rust-agentd', crypto.createHash('sha256').update(String(userId)).digest('hex').slice(0, 24));
    fs.mkdirSync(userDir, { recursive: true });
    const configDir = path.join(userDir, 'extensions');
    fs.mkdirSync(configDir, { recursive: true });
    const extensionEnv = {};
    if (rc.hreCatalog) extensionEnv.ZAALIS_HRE_CATALOG = JSON.stringify(rc.hreCatalog);
    const servers = {};
    const skills = [];
    for (const [index, source] of (mcpServers || []).filter((server) => server && server.enabled !== false).slice(0, 32).entries()) {
      const id = String(source.id || '').trim();
      if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) continue;
      const entry = runtimeMcpEntry(source, index, extensionEnv);
      if (!entry) continue;
      if (source.skill) skills.push(source.skill);
      servers[id] = entry;
    }
    const target = path.join(configDir, 'mcp.json');
    fs.writeFileSync(target, JSON.stringify({ servers }, null, 2), { encoding: 'utf8', mode: 0o600 });
    syncManagedSkills(configDir, skills);
    const client = new AgentdClient({ executable: this.executable, dataDir: userDir, configDir, keys, extensionEnv, runtimeConfig });
    this.clients.set(userId, { fingerprint, criticalFingerprint, client });
    return client;
  }

  async usage(userId, keys, from, to, zone = []) {
    const existing = this.clients.get(userId);
    return (existing && !existing.client.closed ? existing.client : this._client(userId, keys)).request("usage.query", { from_ms: from, to_ms: to, ...(zone.length ? { zone } : {}) });
  }

  async toolInventory(userId, keys, root, mcpServers = []) {
    // Inspect the active daemon without changing its environment/fingerprint:
    // a catalogue request must never interrupt an already running turn.
    const existing = this.clients.get(userId);
    const client = existing && !existing.client.closed ? existing.client : this._client(userId, keys, mcpServers);
    const made = await client.request('session.create', { root, mode: 'chat',
      model: { provider: 'mistral' }, permission_mode: 'read-only' });
    try {
      const result = await client.request('tools.list', { session_id: made.session_id });
      return result.tools || [];
    } finally { await client.request('session.close', { session_id: made.session_id }); }
  }

  // The memories already in a session's context. Sending them again with every
  // message only repeats, at full price, what the model can already read.
  knownMemories(sessionId) { return new Set(this.sessionMemories.get(sessionId)?.ids); }
  _rememberSession(options, result, known, before) {
    const compactions = Number(result.usage?.contextCompactions) || 0;
    const previous = this.sessionMemories.get(result.sessionId);
    // A new session only holds this turn's memories; a compacted one may have
    // lost some: both are allowed to receive the others again.
    const kept = result.sessionId === options.sessionId && compactions === (previous?.compactions || 0);
    const ids = kept ? known : new Set([...known].filter(id => !before.has(id)));
    this.sessionMemories.delete(result.sessionId);
    this.sessionMemories.set(result.sessionId, { ids, compactions });
    if (this.sessionMemories.size > 500) this.sessionMemories.delete(this.sessionMemories.keys().next().value);
  }

  async run(options, onEvent) {
    // What the user asked, without the context added around it.
    const problem = options.request || options.message;
    const since = Date.now();
    let remembered = '', memoryError = '', incomplete = false;
    const known = options.knownMemories || this.knownMemories(options.sessionId), before = this.knownMemories(options.sessionId);
    try {
      if (this.memory) {
        if (this.laboratory) this.memory.importLaboratory(options.userId, this.laboratory);
        remembered = this.memory.recall(options.userId, options.root, problem, known);
      }
    } catch (error) { memoryError = error.message; }
    // Added to this turn, including resumed sessions; never to a provider key.
    const result = await this._run({ ...options, message: remembered ? remembered + '\nDEMANDE ACTUELLE :\n' + options.message : options.message }, event => {
      const frame = event.event;
      if (event.type === 'rust_event' && (['provider_error', 'agent_failed'].includes(frame?.type) || (frame?.type === 'agent_completed' && frame.report?.partial_reason) ||
          (frame?.type === 'agent_state_changed' && ['failed', 'cancelled', 'partial'].includes(frame.state?.state || frame.state)))) incomplete = true;
      if (onEvent) onEvent(event);
    });
    try {
      if (this.memory) {
        if (this.laboratory) this.memory.importLaboratory(options.userId, this.laboratory);
        const outcome = incomplete ? { ...result, error: result.error || 'Tour incomplet' } : result;
        const lesson = options.signal?.aborted || !this.memory.active?.(options.userId, options.root) ? null
          : this.memory.captureLesson(options.userId, options.root, problem, outcome, { conversation: options.conversationId || '', since });
        // A lesson says more than the plain record of the same change.
        const saved = lesson || this.memory.capture(options.userId, options.root, problem, outcome, options.signal?.aborted);
        // Made from this very turn: the session has the original.
        if (saved) known.add(`${saved.id}:${saved.updatedAt}`);
        if (saved) result.memorySaved = { id: saved.id, status: saved.status, kind: saved.kind || 'correction', title: String(saved.problem || '').split('\n')[0].slice(0, 160),
          ...(lesson ? { attempts: saved.attempts, minutes: saved.minutes, occurrences: saved.occurrences, notify: this.memory.settings(options.userId, null).notify } : {}) };
      }
    } catch (error) { memoryError = error.message; }
    if (memoryError) result.memoryWarning = memoryError;
    if (result.sessionId) this._rememberSession(options, result, known, before);
    return result;
  }

  async _run(options, onEvent) {
    for (let attempt = 0; ; attempt += 1) {
      // Synchronize managed MCP skills before pinning the session revision.
      // Per-turn MCP credentials must never be reused by a concurrent chat.
      const owner = options.isolatedTurn ? options.userId + ':hre:' + crypto.randomUUID() : options.userId;
      const runtime = options.isolatedTurn ? { ...options.runtimeConfig, hreCatalog: require('../hre/engine').tools } : options.runtimeConfig;
      const client = this._client(owner, options.keys, options.mcpServers, runtime);
      let started = false;
      client.hold?.();
      try {
        return await this._turn(client, options, (event) => { started = true; onEvent(event); });
      } catch (error) {
        // The core stopped before the turn began (crash, replaced file…):
        // nothing was sent to a model yet, so a new one takes the request.
        if (started || attempt || !client.closed || options.signal?.aborted) throw error;
      } finally {
        client.release?.();
        if (options.isolatedTurn) {
          this.clients.delete(owner);
          for (const [id, entry] of this.knownSessions) if (entry.client === client) this.knownSessions.delete(id);
          client.retire();
        }
      }
    }
  }

  async _turn(client, options, onEvent) {
    const skills = new SkillsStore(this.dataDir);
    // Hooks are read when a session starts too: a changed hooks.json starts a
    // fresh one, like a changed skill.
    const hookStamp = [path.join(skills.directory(options.userId), 'hooks.json'), path.join(String(options.root || ''), '.zaalis', 'hooks.json')]
      .map((file) => { try { const stat = fs.statSync(file); return `${stat.size}:${stat.mtimeMs}`; } catch { return '-'; } }).join('|');
    const skillRevision = skills.revision(options.userId, options.root) + hookStamp;
    if (options.sessionId && this.skillRevisions.has(options.sessionId) && this.skillRevisions.get(options.sessionId) !== skillRevision) options = { ...options, sessionId: undefined };
    const create = {
      root: options.root,
      mode: options.team ? 'team' : 'chat',
      permission_mode: options.permissionMode || 'supervised',
      language: options.language || 'fr',
      history: (options.history || []).filter((item) => item && ['user', 'assistant'].includes(item.role))
        .map((item) => ({ role: item.role, content: String(item.content || '') })),
      ...(options.systemPrompt ? { system_prompt: String(options.systemPrompt).slice(0, 200000) } : {}),
    };
    if (options.budget) create.budget = options.budget;
    if (options.team) create.agents = options.team;
    else create.model = { provider: options.model, model: options.submodel || undefined,
      reasoning: options.reasoningLevel || 0, ...(options.modelCapabilities ? { capabilities: options.modelCapabilities } : {}) };
    let made;
    if (options.sessionId) {
      try {
        // No historical events need to be replayed into the new HTTP response:
        // the conversation already owns them. The daemon still restores its
        // durable agent tree and model history from the same session id.
        made = await client.request('session.resume', { session_id: String(options.sessionId), from_seq: Number.MAX_SAFE_INTEGER });
        // A moved project or a chat attached to a different folder must never
        // revive a daemon session with the old filesystem sandbox.
        const canonical = value => {
          let resolved;
          try { resolved = fs.realpathSync.native(value); } catch { resolved = path.resolve(value || ''); }
          return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        };
        if (!made.workspace || canonical(made.workspace) !== canonical(options.root)) made = null;
      } catch (error) {
        if (!/introuvable|not found|fermée|closed/i.test(String(error.message || ''))) throw error;
      }
    }
    // A resumed daemon keeps its previous permission set. Starting a fresh
    // session when the selector changed prevents an old Auto grant from
    // silently overriding a newly selected Plan or Supervised mode.
    if (made?.resumed && !options.team &&
        made.agents?.[0]?.permissions?.mode !== create.permission_mode) made = null;
    if (made?.resumed && options.team && made.agents?.some(agent => {
      const desired = options.team.find(item => item.role?.name === agent.role?.name);
      return !desired || agent.permissions?.mode !== (desired.permissions?.mode || create.permission_mode);
    })) made = null;
    if (!made) made = await client.request('session.create', create);
    const sessionId = made.session_id;
    this.skillRevisions.set(sessionId, skillRevision);
    onEvent({ type: 'run_started', runId: sessionId, sessionId, conversationId: options.conversationId || null, resumed: !!made.resumed });
    for (const agent of made.agents || []) {
      onEvent({ type: 'rust_event', event: { type: 'agent_spawned', agent } });
    }
    const lead = options.team
      ? made.agents.find((agent) => agent.role && agent.role.name === 'lead') || made.agents[made.agents.length - 1]
      : made.agents[0];
    if (!lead) throw new Error('Session restaurée sans agent principal.');
    if (made.resumed && !options.team) {
      const wanted = create.model;
      if (lead.model && (lead.model.provider !== wanted.provider || lead.model.model !== wanted.model ||
          lead.model.reasoning !== wanted.reasoning || JSON.stringify(lead.model.capabilities || null) !== JSON.stringify(wanted.capabilities || null))) {
        await client.request('agent.update', { session_id: sessionId, agent_id: lead.id, model: wanted });
      }
    }
    const text = new Map();
    const textSegments = new Map();
    const reasoning = new Map();
    const startedTools = new Map();
    const toolResults = [];
    let usage = null;
    // Exact provider-reported figures only: the session total before this
    // prompt (to isolate the turn) and the lead's last measured context.
    const sum = (agents, key) => (agents || []).reduce((n, agent) => n + Number(agent?.usage?.[key] || 0), 0);
    const baseline = { input: sum(made.agents, 'input_tokens'), output: sum(made.agents, 'output_tokens'), cached: sum(made.agents, 'cached_tokens') };
    let leadUsage = lead.usage || null;
    let failure = '';
    this.sessions.set(sessionId, { client, userId: options.userId });
    this.knownSessions.set(sessionId, { client, userId: options.userId });
    let finish, fail;
    const completed = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
    completed.catch(() => {});
    const offClose = typeof client.onClose === 'function'
      ? client.onClose((err) => fail(err instanceof Error ? err : new Error(String(err || 'agentd indisponible'))))
      : () => {};
    const off = client.onSession(sessionId, (frame) => {
      if (frame.type === EVENTS.SESSION_ERROR && frame.code === 'daemon_closed') {
        onEvent({ type: 'rust_event', event: frame });
        fail(new Error(frame.message || 'agentd indisponible'));
        return;
      }
      const agent = String(frame.agent_id || 'session');
      if (frame.type === EVENTS.TEXT_DELTA) {
        // Text written around tool calls comes in separate segments: keep
        // them as separate paragraphs instead of gluing their sentences.
        const previous = text.get(agent) || '', segment = String(frame.segment_id || '');
        const gap = previous && textSegments.get(agent) !== segment && !/\n\s*$/.test(previous) ? '\n\n' : '';
        textSegments.set(agent, segment);
        text.set(agent, previous + gap + String(frame.text || ''));
      }
      if (frame.type === EVENTS.REASONING_DELTA) reasoning.set(agent, (reasoning.get(agent) || '') + String(frame.text || ''));
      if (frame.type === EVENTS.TOOL_STARTED) {
        startedTools.set(String(frame.call_id), { tool: frame.tool, input: frame.input || {} });
        onEvent({ type: 'tool_started', id: frame.call_id, tool: frame.tool, input: frame.input || {}, summary: frame.title });
      }
      if (frame.type === EVENTS.TOOL_COMPLETED) {
        const original = startedTools.get(String(frame.call_id)) || {};
        const outcome = frame.outcome || {};
        const result = { agentId: agent, tool: original.tool || 'outil', input: original.input || {}, summary: outcome.summary || outcome.status || 'termine', text: outcome.result ? JSON.stringify(outcome.result) : (outcome.message || ''), error: outcome.status === 'error', blocked: outcome.status === 'denied', at: Date.now() };
        toolResults.push(result);
        onEvent({ type: 'tool_done', id: frame.call_id, ...result });
      }
      if (frame.type === EVENTS.PERMISSION_REQUESTED) onEvent({ type: 'permission_required', sessionId, requestId: frame.request_id, summary: frame.summary, target: frame.target, risks: frame.risks || [], sessionGrant: frame.session_grant === true });
      if (frame.type === EVENTS.CLARIFICATION_REQUESTED) onEvent({ type: 'clarification_required', sessionId, requestId: frame.request_id, questions: frame.questions });
      if (frame.type === EVENTS.PLAN_READY) {
        const leadId = String(lead.id);
        if (text.get(leadId)) text.set(leadId, text.get(leadId).trimEnd() + '\n\n');
        onEvent({ type: 'plan_required', sessionId, requestId: frame.request_id, content: frame.content });
      }
      if (frame.type === EVENTS.BUDGET_EXHAUSTED) onEvent({ type: 'budget_required', sessionId, requestId: frame.request_id, limit: frame.limit, usage: frame.usage });
      if (frame.type === EVENTS.AGENT_STATE_CHANGED) onEvent({ type: 'agent_state', agentId: frame.agent_id, state: frame.state });
      if (frame.type === EVENTS.PROVIDER_ERROR || frame.type === EVENTS.AGENT_FAILED) failure = frame.message || frame.error || 'Erreur agent.';
      if (frame.type === EVENTS.USAGE_UPDATED && String(frame.agent_id || '') === String(lead.id) && frame.usage) {
        leadUsage = frame.usage;
        if (leadUsage.context_tokens) onEvent({ type: 'context_measured', sessionId, tokens: leadUsage.context_tokens, compactions: leadUsage.context_compactions || 0 });
      }
      if (frame.type === EVENTS.TURN_COMPLETED) { usage = frame.usage || usage; finish(); }
      onEvent({ type: 'rust_event', event: frame });
    });
    let abortHandler = null, abortTimer = null;
    if (options.signal) {
      abortHandler = () => {
        client.request(METHODS.SESSION_CANCEL, { session_id: sessionId }).catch(() => {});
        // A core that never confirms must not keep the conversation locked.
        abortTimer = setTimeout(() => fail(Object.assign(new Error('Tâche arrêtée.'), { status: 499 })), ABORT_GRACE_MS);
        abortTimer.unref?.();
      };
      if (options.signal.aborted) abortHandler(); else options.signal.addEventListener('abort', abortHandler, { once: true });
    }
    try {
      await client.request(METHODS.SESSION_PROMPT, { session_id: sessionId, text: options.message, images: options.images || [] });
      await completed;
      const leadId = String(lead.id);
      return {
        response: text.get(leadId) || '',
        thinking: reasoning.get(leadId) || '',
        usage: usage ? {
          input: usage.input_tokens,
          output: usage.output_tokens,
          cached: usage.cached_tokens || 0,
          reasoning: usage.reasoning_tokens || 0,
          toolCalls: usage.tool_calls || 0,
          rounds: usage.rounds || 0,
          webQueries: usage.web_queries || 0,
          webResults: usage.web_results || 0,
          webPagesRead: usage.web_pages_read || 0,
          contextCompactions: usage.context_compactions || 0,
          // Lead agent: tokens in its most recent measured provider call.
          context: Number(leadUsage?.context_tokens || 0),
          turnInput: Math.max(0, Number(usage.input_tokens || 0) - baseline.input),
          turnCached: Math.max(0, Number(usage.cached_tokens || 0) - baseline.cached),
          turnOutput: Math.max(0, Number(usage.output_tokens || 0) - baseline.output),
        } : null,
        toolResults,
        sessionId,
        ...(failure && !text.get(leadId) ? { error: failure } : {})
      };
    } finally {
      if (options.signal && abortHandler) options.signal.removeEventListener('abort', abortHandler);
      clearTimeout(abortTimer);
      offClose();
      off();
      this.sessions.delete(sessionId);
    }
  }

  async compact(userId, sessionId) {
    const entry = this.knownSessions.get(sessionId);
    if (!entry || entry.userId !== userId || entry.client.closed) {
      throw Object.assign(new Error('Rouvrez la session avant de la compacter.'), { status: 404 });
    }
    if (this.sessions.has(sessionId)) throw Object.assign(new Error('Tour en cours.'), { status: 409 });
    this.sessionMemories.delete(sessionId);
    return entry.client.request(METHODS.SESSION_COMPACT, { session_id: sessionId });
  }

  async decide(userId, body) {
    const session = this.sessions.get(String(body.sessionId || ''));
    if (!session || session.userId !== userId) throw Object.assign(new Error('Session interactive introuvable.'), { status: 404 });
    const base = { session_id: body.sessionId, request_id: body.requestId };
    if (body.kind === 'permission') return session.client.request(METHODS.PERMISSION_DECIDE, { ...base, answer: body.allow ? { allow: { scope: body.scope || 'once' } } : 'deny' });
    if (body.kind === 'plan') return session.client.request(body.allow ? METHODS.PLAN_APPROVE : METHODS.PLAN_REJECT, { ...base, feedback: body.feedback || undefined });
    if (body.kind === 'budget') return session.client.request(METHODS.BUDGET_EXTEND, { ...base, additional_tokens: body.additionalTokens, stop: !!body.stop });
    if (body.kind === 'clarification') return session.client.request(METHODS.CLARIFICATION_DECIDE, { ...base, answers: body.answers || {} });
    throw Object.assign(new Error('Decision interactive invalide.'), { status: 400 });
  }

  async processes(userId) {
    const all = [];
    for (const [sessionId, entry] of this.knownSessions) {
      if (entry.userId !== userId) continue;
      try {
        const result = await entry.client.request('process.list', { session_id: sessionId });
        for (const item of result.processes || []) all.push({ ...item, sessionId });
      } catch (error) {
        if (/introuvable|not found|fermée|closed|inconnue/i.test(String(error.message || ''))) this.knownSessions.delete(sessionId);
      }
    }
    return all;
  }

  async killProcess(userId, sessionId, processId) {
    const entry = this.knownSessions.get(String(sessionId || ''));
    if (!entry || entry.userId !== userId) throw Object.assign(new Error('Processus introuvable.'), { status: 404 });
    return entry.client.request('process.kill', { session_id: String(sessionId), process_id: String(processId || '') });
  }

  /**
   * Apply a new permission mode to every task of this user that is running now.
   * The agents adopt it before their next tool call, so nobody has to stop the
   * task and send "continue" again.
   */
  async setPermissionMode(userId, mode) {
    let applied = 0;
    for (const [sessionId, session] of this.sessions) {
      if (session.userId !== userId) continue;
      try {
        await session.client.request('session.permission_mode', { session_id: String(sessionId), mode });
        applied += 1;
      } catch { /* the task ended in the meantime */ }
    }
    return applied;
  }

  async cancel(userId, sessionId, agentId) {
    const session = this.sessions.get(String(sessionId || ''));
    if (!session || session.userId !== userId) throw Object.assign(new Error('Tache introuvable.'), { status: 404 });
    await session.client.request('session.cancel', { session_id: String(sessionId),
      ...(agentId ? { agent_id: String(agentId) } : {}) });
    return { cancelled: true };
  }

  /**
   * Create a new reactive blackboard swarm session on the Rust daemon.
   */
  async createSwarm(userId, options) {
    const opts = options || {};
    const root = typeof opts.root === 'string' ? opts.root.trim() : '';
    let isDir = false;
    if (root) {
      try { isDir = fs.statSync(root).isDirectory(); } catch { /* missing or unreadable: skipped */ }
    }
    if (!root || !isDir) {
      throw Object.assign(new Error('Dossier racine du swarm invalide ou introuvable.'), { status: 400 });
    }
    const client = this._client(userId, opts.keys, opts.mcpServers, opts.runtimeConfig);
    const params = {
      root,
      mode: 'swarm',
      permission_mode: opts.permissionMode || opts.permission_mode || 'supervised',
      language: opts.language || 'fr',
    };
    if (opts.model) {
      params.model = typeof opts.model === 'string'
        ? { provider: opts.model, ...(opts.submodel ? { model: opts.submodel } : {}) }
        : opts.model;
    }
    if (Array.isArray(opts.agents) && opts.agents.length) params.agents = opts.agents;
    if (opts.budget) params.budget = opts.budget;
    const systemPrompt = opts.systemPrompt ?? opts.system_prompt;
    if (systemPrompt) params.system_prompt = String(systemPrompt).slice(0, 200000);
    if (opts.title !== undefined && opts.title !== null) params.title = String(opts.title);
    if (opts.goal !== undefined && opts.goal !== null) params.goal = String(opts.goal);

    const made = await client.request(METHODS.SESSION_CREATE, params);
    const sid = String(made.session_id);
    this.knownSessions.set(sid, { userId, client, root });
    return { sessionId: made.session_id, agents: made.agents || [], seq: made.seq ?? 0 };
  }

  /**
   * Resolve an active swarm session owned by `userId`, resuming from disk if keys are provided.
   */
  async _swarmSession(userId, sessionId, options) {
    const sid = String(sessionId || '');
    if (!sid) throw Object.assign(new Error('Session swarm introuvable.'), { status: 404 });
    const entry = this.knownSessions.get(sid);
    if (entry) {
      if (entry.userId !== userId) {
        throw Object.assign(new Error('Session swarm introuvable.'), { status: 404 });
      }
      if (!entry.client.closed) return entry;
    }
    if (options && options.keys) {
      const client = this._client(userId, options.keys, options.mcpServers, options.runtimeConfig);
      let resumed;
      try {
        resumed = await client.request(METHODS.SESSION_RESUME, { session_id: sid, from_seq: Number.MAX_SAFE_INTEGER });
      } catch (error) {
        if (error && (error.status === 404 || /introuvable|not found|fermée|closed/i.test(String(error.message || '')))) {
          throw Object.assign(new Error('Session swarm introuvable.'), { status: 404 });
        }
        throw error;
      }
      const next = { userId, client, root: resumed.workspace || options.root || '' };
      this.knownSessions.set(sid, next);
      return next;
    }
    throw Object.assign(new Error('Session swarm introuvable.'), { status: 404 });
  }

  async swarmState(userId, sessionId, fromSeq = 0, options) {
    const entry = await this._swarmSession(userId, sessionId, options);
    const seq = Number(fromSeq);
    return entry.client.request(METHODS.SWARM_STATE, {
      session_id: String(sessionId),
      from_seq: Number.isFinite(seq) && seq >= 0 ? Math.floor(seq) : 0,
    });
  }

  async swarmPost(userId, sessionId, payload, options) {
    const entry = await this._swarmSession(userId, sessionId, options);
    const p = payload || {};
    const threadId = p.threadId ?? p.thread_id;
    const taskId = p.taskId ?? p.task_id;
    return entry.client.request(METHODS.SWARM_POST, {
      session_id: String(sessionId),
      ...(p.author !== undefined && p.author !== null && p.author !== '' ? { author: p.author } : {}),
      ...(p.kind ? { kind: p.kind } : {}),
      body: String(p.body ?? ''),
      ...(threadId ? { thread_id: String(threadId) } : {}),
      ...(taskId ? { task_id: String(taskId) } : {}),
      ...(Array.isArray(p.artifacts) && p.artifacts.length ? { artifacts: p.artifacts } : {}),
    });
  }

  async swarmAddMember(userId, sessionId, payload, options) {
    const entry = await this._swarmSession(userId, sessionId, options);
    const p = payload || {};
    const swarmRole = p.swarmRole ?? p.swarm_role;
    const workspaceMode = p.workspaceMode ?? p.workspace_mode;
    const contextOrigin = p.contextOrigin ?? p.context_origin;
    const parentId = p.parentId ?? p.parent_id;
    const role = p.role && typeof p.role === 'object'
      ? p.role
      : { name: String(p.role || p.name || 'worker') };
    const model = typeof p.model === 'string' ? { provider: p.model } : p.model;
    return entry.client.request(METHODS.SWARM_MEMBER_ADD, {
      session_id: String(sessionId),
      name: String(p.name || ''),
      brief: String(p.brief ?? ''),
      role,
      ...(swarmRole ? { swarm_role: swarmRole } : {}),
      ...(model ? { model } : {}),
      ...(p.permissions ? { permissions: p.permissions } : {}),
      ...(p.budget ? { budget: p.budget } : {}),
      ...(workspaceMode ? { workspace_mode: workspaceMode } : {}),
      ...(contextOrigin ? { context_origin: contextOrigin } : {}),
      ...(parentId ? { parent_id: String(parentId) } : {}),
    });
  }

  async swarmSwitchModel(userId, sessionId, payload, options) {
    const entry = await this._swarmSession(userId, sessionId, options);
    const p = payload || {};
    const agentId = p.agentId ?? p.agent_id;
    const model = typeof p.model === 'string' ? { provider: p.model } : p.model;
    return entry.client.request(METHODS.SWARM_MEMBER_MODEL, {
      session_id: String(sessionId),
      ...(agentId ? { agent_id: String(agentId) } : {}),
      ...(p.name ? { name: String(p.name) } : {}),
      model,
      ...(p.reason !== undefined ? { reason: String(p.reason) } : {}),
    });
  }

  async swarmKillMember(userId, sessionId, payload, options) {
    const entry = await this._swarmSession(userId, sessionId, options);
    const p = payload || {};
    const agentId = p.agentId ?? p.agent_id;
    const discardUnmerged = p.discardUnmerged ?? p.discard_unmerged;
    return entry.client.request(METHODS.SWARM_MEMBER_KILL, {
      session_id: String(sessionId),
      ...(agentId ? { agent_id: String(agentId) } : {}),
      ...(p.name ? { name: String(p.name) } : {}),
      ...(discardUnmerged !== undefined ? { discard_unmerged: Boolean(discardUnmerged) } : {}),
    });
  }

  async swarmCreateThread(userId, sessionId, payload, options) {
    const entry = await this._swarmSession(userId, sessionId, options);
    const p = payload || {};
    return entry.client.request(METHODS.SWARM_THREAD_CREATE, {
      session_id: String(sessionId),
      title: String(p.title ?? ''),
      ...(p.description !== undefined ? { description: String(p.description) } : {}),
    });
  }

  async swarmUpdateThread(userId, sessionId, payload, options) {
    const entry = await this._swarmSession(userId, sessionId, options);
    const p = payload || {};
    const threadId = p.threadId ?? p.thread_id;
    return entry.client.request(METHODS.SWARM_THREAD_UPDATE, {
      session_id: String(sessionId),
      thread_id: String(threadId || ''),
      ...(p.title !== undefined ? { title: String(p.title) } : {}),
      ...(p.description !== undefined ? { description: String(p.description) } : {}),
      ...(p.status !== undefined ? { status: p.status } : {}),
    });
  }

  async swarmCreateTask(userId, sessionId, payload, options) {
    const entry = await this._swarmSession(userId, sessionId, options);
    const p = payload || {};
    const threadId = p.threadId ?? p.thread_id;
    const acceptanceCriteria = p.acceptanceCriteria ?? p.acceptance_criteria;
    const dependsOn = p.dependsOn ?? p.depends_on;
    const filesOwned = p.filesOwned ?? p.files_owned;
    return entry.client.request(METHODS.SWARM_TASK_CREATE, {
      session_id: String(sessionId),
      thread_id: String(threadId || ''),
      title: String(p.title ?? ''),
      ...(p.description !== undefined ? { description: String(p.description) } : {}),
      ...(acceptanceCriteria !== undefined ? { acceptance_criteria: String(acceptanceCriteria) } : {}),
      ...(p.assignee ? { assignee: String(p.assignee) } : {}),
      ...(p.reviewer ? { reviewer: String(p.reviewer) } : {}),
      ...(Array.isArray(dependsOn) && dependsOn.length ? { depends_on: dependsOn.map(String) } : {}),
      ...(Array.isArray(filesOwned) && filesOwned.length ? { files_owned: filesOwned.map(String) } : {}),
    });
  }

  async swarmUpdateTask(userId, sessionId, payload, options) {
    const entry = await this._swarmSession(userId, sessionId, options);
    const p = payload || {};
    const taskId = p.taskId ?? p.task_id;
    const expectedVersion = p.expectedVersion ?? p.expected_version;
    const artifactRefs = p.artifactRefs ?? p.artifact_refs;
    return entry.client.request(METHODS.SWARM_TASK_UPDATE, {
      session_id: String(sessionId),
      task_id: String(taskId || ''),
      ...(p.status !== undefined ? { status: p.status } : {}),
      ...(p.assignee !== undefined && p.assignee !== null && p.assignee !== '' ? { assignee: String(p.assignee) } : {}),
      ...(p.reviewer !== undefined && p.reviewer !== null && p.reviewer !== '' ? { reviewer: String(p.reviewer) } : {}),
      ...(expectedVersion !== undefined && expectedVersion !== null ? { expected_version: Number(expectedVersion) } : {}),
      ...(Array.isArray(artifactRefs) && artifactRefs.length ? { artifact_refs: artifactRefs.map(String) } : {}),
    });
  }

  async swarmLand(userId, sessionId, payload, options) {
    const entry = await this._swarmSession(userId, sessionId, options);
    const p = payload || {};
    const agentId = p.agentId ?? p.agent_id;
    const taskId = p.taskId ?? p.task_id;
    const verifyCommand = p.verifyCommand ?? p.verify_command;
    return entry.client.request(METHODS.SWARM_MERGE_LAND, {
      session_id: String(sessionId),
      agent_id: String(agentId || ''),
      ...(taskId ? { task_id: String(taskId) } : {}),
      ...(verifyCommand !== undefined && verifyCommand !== null ? { verify_command: String(verifyCommand) } : {}),
    });
  }

  async swarmMergeStatus(userId, sessionId, options) {
    const entry = await this._swarmSession(userId, sessionId, options);
    return entry.client.request(METHODS.SWARM_MERGE_STATUS, {
      session_id: String(sessionId),
    });
  }

  async swarmPrompt(userId, sessionId, text, images = [], options) {
    const entry = await this._swarmSession(userId, sessionId, options);
    const agentId = options && (options.agentId ?? options.agent_id);
    return entry.client.request(METHODS.SESSION_PROMPT, {
      session_id: String(sessionId),
      text: String(text ?? ''),
      ...(agentId ? { agent_id: String(agentId) } : {}),
      ...(Array.isArray(images) && images.length ? { images } : {}),
    });
  }

  /**
   * Subscribe to live EventFrames and daemon-close events for a swarm session.
   */
  subscribeSwarm(userId, sessionId, onFrame, onClose) {
    const sid = String(sessionId || '');
    const entry = this.knownSessions.get(sid);
    if (!entry || entry.userId !== userId || entry.client.closed) {
      throw Object.assign(new Error('Session swarm introuvable.'), { status: 404 });
    }
    const offEvent = typeof entry.client.onEvent === 'function'
      ? entry.client.onEvent((frame) => {
          if (frame && String(frame.session_id) === sid && typeof onFrame === 'function') onFrame(frame);
        })
      : typeof entry.client.onSession === 'function'
        ? entry.client.onSession(sid, (frame) => {
            if (frame && String(frame.session_id) === sid && typeof onFrame === 'function') onFrame(frame);
          })
        : () => {};
    const offClose = typeof entry.client.onClose === 'function' && typeof onClose === 'function'
      ? entry.client.onClose((err) => onClose(err))
      : () => {};
    let unsubscribed = false;
    return () => {
      if (unsubscribed) return;
      unsubscribed = true;
      try { offEvent(); } catch { /* a listener must not break the others */ }
      try { offClose(); } catch { /* a listener must not break the others */ }
    };
  }

  async close() {
    const stops = [...this.clients.values()].map((entry) => entry.client.stop());
    this.clients.clear();
    await Promise.allSettled(stops);
  }
}

module.exports = { AgentdClient, RustAgentBridge, findAgentd, syncManagedSkills, runtimeMcpEntry };
