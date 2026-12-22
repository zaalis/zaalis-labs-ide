// @ts-check
'use strict';

// Chats, tasks, history and recent projects.

const fs = require('fs');
const path = require('path');
const workspaceContext = require('../../agent/workspace-context');
const { registerParityRoutes } = require('../../services/parity-routes');

const { DATA_DIR, app } = require('./environment');
const { loadUsers, saveUsers, userApiKeys } = require('./accounts');
const { continuation, conversationEvents, conversationStore, generalMemory, rustAgentBridge, taskService } = require('./services');
const { agentMcpServersFor } = require('./mcp-routes');

// ---------------------------------------------------------------------------
// PER-USER CHATS API (protected)
// ---------------------------------------------------------------------------
app.get('/api/chats', (req, res) => {
  const kind = req.query.kind === 'agents' ? 'agents' : 'chat';
  // An unreadable history is an error: answered as empty, the window would
  // then save that emptiness over it.
  try { res.json(conversationStore.read(req.user.id, kind)); }
  catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/chats', (req, res) => {
  try {
    const conversations = (req.body && req.body.conversations) || [];
    const kind = req.body && req.body.kind === 'agents' ? 'agents' : 'chat';
    const merged = conversationStore.mergeLegacy(req.user.id, kind, continuation.merge(req.user.id, kind, conversations));
    res.json({ success: true, conversations: merged });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

registerParityRoutes(app, { conversations: conversationStore, events: conversationEvents, memory: generalMemory, tasks: taskService,
  tools: async (user, query) => {
    const root = workspaceContext.agentRoot(query, user, path.join(DATA_DIR, 'chat-workspaces', user.id));
    const tools = await rustAgentBridge.toolInventory(user.id, userApiKeys(user), root, await agentMcpServersFor(user));
    const needle = String(query.q || '').trim().toLowerCase();
    return tools.filter(tool => !needle || `${tool.name} ${tool.description}`.toLowerCase().includes(needle));
  },
});

// ---------------------------------------------------------------------------
// PER-USER RECENT PROJECTS (protected)
// ---------------------------------------------------------------------------
// Mirrored from the desktop so the mobile remote's "Projets" list shows the
// same folders the user has opened on the PC. Read-only for mobile sessions.
app.get('/api/recent-projects', (req, res) => {
  res.json({ projects: Array.isArray(req.user.recentProjects) ? req.user.recentProjects : [] });
});

app.put('/api/recent-projects', (req, res) => {
  if (req.isMobile) return res.status(403).json({ error: 'Action indisponible en mode mobile.' });
  try {
    const list = (req.body && req.body.projects) || [];
    const clean = Array.isArray(list)
      ? list.filter((p) => typeof p === 'string' && p.trim()).slice(0, 12)
      : [];
    const users = loadUsers();
    const u = users.find((x) => x.id === req.user.id);
    if (!u) return res.status(404).json({ error: 'Utilisateur non trouve.' });
    u.recentProjects = clean;
    saveUsers(users);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
// ---------------------------------------------------------------------------
// CHAT HISTORY API
// ---------------------------------------------------------------------------

// GET /api/history?project=...
app.get('/api/history', (req, res) => {
  try {
    const project = String(req.query.project || '');
    if (!project) return res.status(400).json({ error: 'project query param is required' });

    const historyPath = path.join(project, '.zaalis', 'history.json');

    if (!fs.existsSync(historyPath)) {
      return res.json([]);
    }

    const raw = fs.readFileSync(historyPath, 'utf-8');
    const data = JSON.parse(raw);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/history  { project, conversations }
app.post('/api/history', (req, res) => {
  try {
    const { project, conversations } = req.body;
    if (!project) return res.status(400).json({ error: 'project is required' });

    const dirPath = path.join(project, '.zaalis');
    fs.mkdirSync(dirPath, { recursive: true });

    const historyPath = path.join(dirPath, 'history.json');
    fs.writeFileSync(historyPath, JSON.stringify(conversations, null, 2), 'utf-8');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
