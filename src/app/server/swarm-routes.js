// @ts-check
'use strict';

// Agent teams.

const path = require('path');
const workspaceContext = require('../../agent/workspace-context');

const { DATA_DIR, app } = require('./environment');
const { userApiKeys } = require('./accounts');
const { githubIntegration, rustAgentBridge } = require('./services');
const { sharedConfigForUser } = require('./shared-config');
const { compatEndpointsFor, providerBinding } = require('./providers');
const { agentMcpServersFor } = require('./mcp-routes');
const gguf = require('./gguf-engine'); // read live: the port is chosen at each start
const { browserToolConfig, stableComputerConfig, stableWorkspaceConfig } = require('./agent-tools');

async function swarmSessionOptions(req, githubReadOnly = false) {
  return {
    keys: userApiKeys(req.user),
    mcpServers: await agentMcpServersFor(req.user),
    runtimeConfig: {
      githubReadOnly,
      ...(githubReadOnly || req.isMobile || req.isTunnel ? {} : { githubToken: githubIntegration.token(req.user.id) || undefined }),
      ollamaUrl: sharedConfigForUser(req.user).ollamaUrl,
      ggufUrl: `http://127.0.0.1:${gguf.enginePort}`,
      compatEndpoints: compatEndpointsFor(req.user),
      ...browserToolConfig(req),
      ...stableWorkspaceConfig(req),
      ...stableComputerConfig(req),
    },
  };
}

function swarmRoute(handler) {
  return async (req, res) => {
    try {
      const options = await swarmSessionOptions(req);
      res.json(await handler(req, options));
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || String(error) });
    }
  };
}

app.post('/api/swarm/create', async (req, res) => {
  try {
    const body = req.body || {};
    const root = workspaceContext.agentRoot(body, req.user, path.join(DATA_DIR, 'chat-workspaces', req.user.id));
    const githubReadOnly = await githubIntegration.readOnly(req.user.id, root);
    const options = await swarmSessionOptions(req, githubReadOnly);
    let model = body.model;
    if (typeof model === 'string' && model.trim()) {
      model = providerBinding(model.trim(), body.submodel) || { provider: model.trim(), ...(body.submodel ? { model: body.submodel } : {}) };
    }
    const agents = Array.isArray(body.agents)
      ? body.agents.map((agent) => ({
          ...agent,
          ...(githubReadOnly ? { permissions: { ...(agent.permissions || {}), mode: 'read-only' } } : {}),
          ...(agent && agent.model && typeof agent.model === 'object'
            ? { model: { ...agent.model, ...(providerBinding(agent.model.provider, agent.model.model) || {}) } }
            : {}),
        }))
      : undefined;
    res.json(await rustAgentBridge.createSwarm(req.user.id, {
      ...options,
      root,
      permissionMode: githubReadOnly ? 'read-only' : (body.permissionMode || body.permission_mode || 'supervised'),
      language: body.language || 'fr',
      model,
      agents,
      budget: body.budget,
      systemPrompt: body.systemPrompt ?? body.system_prompt,
      title: body.title,
      goal: body.goal,
    }));
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message || String(error) });
  }
});

app.post('/api/swarm/:sessionId/prompt', swarmRoute((req, options) => {
  const body = req.body || {};
  const agentId = body.agentId ?? body.agent_id;
  return rustAgentBridge.swarmPrompt(
    req.user.id,
    req.params.sessionId,
    body.text ?? body.message ?? '',
    Array.isArray(body.images) ? body.images : [],
    { ...options, ...(agentId ? { agentId } : {}) }
  );
}));

app.get('/api/swarm/:sessionId/state', swarmRoute((req, options) => {
  const fromSeq = Number(req.query?.fromSeq ?? req.query?.from_seq ?? 0);
  return rustAgentBridge.swarmState(req.user.id, req.params.sessionId, fromSeq, options);
}));

app.get('/api/swarm/:sessionId/stream', async (req, res) => {
  try {
    const fromSeq = Number(req.query?.fromSeq ?? req.query?.from_seq ?? 0);
    const options = await swarmSessionOptions(req);
    const initial = await rustAgentBridge.swarmState(req.user.id, req.params.sessionId, fromSeq, options);
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    res.write(`event: state\ndata: ${JSON.stringify(initial)}\n\n`);

    let closed = false;
    let pingTimer = null;
    let unsubscribe = () => {};
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      unsubscribe();
    };
    unsubscribe = rustAgentBridge.subscribeSwarm(
      req.user.id,
      req.params.sessionId,
      (frame) => {
        if (closed || res.writableEnded) return;
        try { res.write(`data: ${JSON.stringify(frame)}\n\n`); } catch { /* the client has disconnected */ }
      },
      (err) => {
        if (closed || res.writableEnded) return;
        try {
          res.write(`event: close\ndata: ${JSON.stringify({ error: err ? (err.message || String(err)) : 'daemon closed' })}\n\n`);
        } catch { /* the client has disconnected */ }
        cleanup();
        try { if (!res.writableEnded) res.end(); } catch { /* the client has disconnected */ }
      }
    );
    pingTimer = setInterval(() => {
      if (closed || res.writableEnded) return;
      try { res.write(': ping\n\n'); } catch { /* the client has disconnected */ }
    }, 25000);
    if (typeof pingTimer.unref === 'function') pingTimer.unref();
    req.on('close', cleanup);
    res.on('close', cleanup);
  } catch (error) {
    if (!res.headersSent) {
      res.status(error.status || 500).json({ error: error.message || String(error) });
    } else if (!res.writableEnded) {
      try { res.end(); } catch { /* the client has disconnected */ }
    }
  }
});

app.post('/api/swarm/:sessionId/post', swarmRoute((req, options) =>
  rustAgentBridge.swarmPost(req.user.id, req.params.sessionId, req.body || {}, options)
));

app.post('/api/swarm/:sessionId/members', swarmRoute((req, options) =>
  rustAgentBridge.swarmAddMember(req.user.id, req.params.sessionId, req.body || {}, options)
));

app.post('/api/swarm/:sessionId/members/model', swarmRoute((req, options) =>
  rustAgentBridge.swarmSwitchModel(req.user.id, req.params.sessionId, req.body || {}, options)
));

app.post('/api/swarm/:sessionId/members/kill', swarmRoute((req, options) =>
  rustAgentBridge.swarmKillMember(req.user.id, req.params.sessionId, req.body || {}, options)
));

app.post('/api/swarm/:sessionId/threads', swarmRoute((req, options) =>
  rustAgentBridge.swarmCreateThread(req.user.id, req.params.sessionId, req.body || {}, options)
));

app.patch('/api/swarm/:sessionId/threads/:threadId', swarmRoute((req, options) =>
  rustAgentBridge.swarmUpdateThread(req.user.id, req.params.sessionId, { ...(req.body || {}), threadId: req.params.threadId }, options)
));

app.post('/api/swarm/:sessionId/tasks', swarmRoute((req, options) =>
  rustAgentBridge.swarmCreateTask(req.user.id, req.params.sessionId, req.body || {}, options)
));

app.patch('/api/swarm/:sessionId/tasks/:taskId', swarmRoute((req, options) =>
  rustAgentBridge.swarmUpdateTask(req.user.id, req.params.sessionId, { ...(req.body || {}), taskId: req.params.taskId }, options)
));

app.post('/api/swarm/:sessionId/merge/land', swarmRoute((req, options) =>
  rustAgentBridge.swarmLand(req.user.id, req.params.sessionId, req.body || {}, options)
));

app.get('/api/swarm/:sessionId/merge/status', swarmRoute((req, options) =>
  rustAgentBridge.swarmMergeStatus(req.user.id, req.params.sessionId, options)
));
