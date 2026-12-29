'use strict';
// ACP v1 over stdio. The authenticated loopback server owns the Rust agent,
// workspace permissions, tools and account. Never forward cookies to clients.
const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { createStreamState } = require('./stream-state');

function createAgent({ send, stream, post, model, submodel, version }) {
  const sessions = new Map(), pending = new Map();
  let initialized = false;
  const emit = payload => send({ jsonrpc: '2.0', ...payload });
  const update = (sessionId, message) => emit({ method: 'session/update', params: { sessionId, update: message } });
  function cancel(state) {
    if (!state?.controller) return;
    state.controller.abort();
    if (state.core) void post('/api/agent-runs/' + encodeURIComponent(state.core) + '/cancel', {}).catch(() => {});
    for (const [id, request] of pending) if (request.state === state) pending.delete(id);
  }
  async function prompt(state, params) {
    const { sessionId } = params;
    if (state.controller) throw new Error('Tour en cours');
    if (!Array.isArray(params.prompt) || params.prompt.some(p => p.type !== 'text' || typeof p.text !== 'string')) throw new Error('Texte requis');
    const message = params.prompt.map(p => p.text).join('\n');
    if (!message.trim()) throw new Error('Message vide');
    const live = createStreamState();
    const controller = new AbortController();
    state.controller = controller;
    const say = text => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    const onEvent = event => {
      if (controller.signal.aborted) return;
      if (event.type === 'run_started') state.core = event.sessionId;
      const chunk = live.accept(event);
      if (chunk?.kind === 'text') say(chunk.delta);
      if (event.type === 'tool_started') update(sessionId, { sessionUpdate: 'tool_call', toolCallId: event.id, title: event.summary || event.tool, status: 'in_progress' });
      if (event.type === 'tool_done') update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: event.id, status: event.error || event.blocked ? 'failed' : 'completed' });
      if (['permission_required', 'plan_required', 'budget_required'].includes(event.type)) {
        const id = randomUUID();
        pending.set(id, { state, event });
        emit({ id, method: 'session/request_permission', params: { sessionId,
          toolCall: { toolCallId: event.callId || event.requestId, title: [event.summary || event.content || 'Prolonger le budget', event.target, ...(event.risks || [])].filter(Boolean).join('\n') },
          options: [{ optionId: 'deny', name: 'Refuser', kind: 'reject_once' }, { optionId: 'allow', name: 'Autoriser une fois', kind: 'allow_once' }] } });
      }
      if (event.type === 'clarification_required') {
        say(event.questions.map(q => q.prompt).join('\n'));
        void post('/api/rust-core/decision', { kind: 'clarification', sessionId: event.sessionId, requestId: event.requestId, answers: {} }).catch(() => cancel(state));
      }
    };
    try {
      if (message.trim() === '/compact') {
        const data = state.core && await post('/api/rust-core/compact', { sessionId: state.core });
        say(data ? 'Historique estimé · ' + data.before + ' → ' + data.after + ' tokens' : 'Historique vide');
      } else {
        const r = await stream({ model, submodel, message, root: state.root, sessionId: state.core,
          permissionMode: 'supervised', stream: true, language: 'fr' }, onEvent, controller.signal);
        if (!controller.signal.aborted) {
          if (r.status !== 200 || r.json?.error) throw new Error(r.json?.error || 'Erreur du moteur ' + r.status);
          if (r.json?.sessionId) state.core = r.json.sessionId;
          if (!live.state.text && r.json?.response) say(r.json.response);
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      state.controller = null;
      for (const [id, request] of pending) if (request.state === state) pending.delete(id);
    }
    return { stopReason: controller.signal.aborted ? 'cancelled' : 'end_turn' };
  }
  async function accept(packet) {
    const { id, method, params = {} } = packet || {};
    const fail = (code, message) => { if (id !== undefined) emit({ id, error: { code, message } }); };
    try {
      if (!method) {
        const request = pending.get(id);
        if (!request) return;
        pending.delete(id);
        const { state, event } = request;
        const outcome = packet.result?.outcome;
        const allow = !packet.error && outcome?.outcome === 'selected' && outcome.optionId === 'allow';
        await post('/api/rust-core/decision', { sessionId: event.sessionId, requestId: event.requestId,
          kind: event.type.split('_')[0], scope: 'once', allow, stop: !allow }).catch(() => cancel(state));
        return;
      }
      if (method === 'session/cancel') return cancel(sessions.get(params.sessionId));
      if (id === undefined) return;
      let result;
      if (method === 'initialize') {
        initialized = true;
        result = { protocolVersion: 1, agentInfo: { name: 'zaalis', version }, agentCapabilities: { loadSession: false }, authMethods: [] };
      } else if (!initialized) return fail(-32600, 'initialize requis');
      else if (method === 'session/new') {
        if (!path.isAbsolute(params.cwd) || !fs.statSync(params.cwd).isDirectory()) return fail(-32602, 'Dossier absolu requis');
        if (params.mcpServers?.length) return fail(-32602, 'Configurer les serveurs MCP dans Zaalis');
        const sessionId = randomUUID();
        sessions.set(sessionId, { root: fs.realpathSync(params.cwd) });
        result = { sessionId };
      } else if (method === 'session/prompt') {
        const state = sessions.get(params.sessionId);
        if (!state) return fail(-32602, 'Session inconnue');
        result = await prompt(state, params);
      } else return fail(-32601, 'Méthode inconnue');
      emit({ id, result });
    } catch (error) { fail(-32603, error.message); }
  }
  return { accept, close() { for (const state of sessions.values()) cancel(state); } };
}

async function serve(connection) {
  const { requestStream, authed, session, VERSION } = connection;
  const send = packet => process.stdout.write(JSON.stringify(packet) + '\n');
  const agent = createAgent({ send, model: session.model || 'claude', submodel: session.submodel, version: VERSION,
    stream: (body, onEvent, signal) => requestStream('POST', '/api/agent-chat', { body, cookie: session.cookie, onEvent, signal }),
    post: async (route, body) => {
      const r = await authed('POST', route, body);
      if (r.status !== 200) throw new Error(r.json?.error || 'HTTP ' + r.status);
      return r.json;
    } });
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    try { void agent.accept(JSON.parse(line)); }
    catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON invalide' } }); }
  }
  agent.close();
}
module.exports = { createAgent, serve };
