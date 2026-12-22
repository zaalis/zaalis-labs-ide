// @ts-check
'use strict';

// Skills, commands, hooks and checkpoints.

const fs = require('fs');
const path = require('path');
const workspaceContext = require('../../agent/workspace-context');

const { app } = require('./environment');
const { commandsStore, fileCheckpoints, githubIntegration, skillsStore } = require('./services');

app.get('/api/skills-settings', (req, res) => { try { res.json(skillsStore.settings(req.user.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
app.put('/api/skills-settings', (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Action réservée au desktop.' });
  try { res.json(skillsStore.settings(req.user.id, req.body || {})); } catch (e) { res.status(400).json({ error: e.message }); }
});
function skillProject(req) {
  const root = req.query.root || req.body?.root;
  return root ? workspaceContext.agentRoot({ root: String(root) }, req.user) : undefined;
}
app.delete('/api/skills/:name', (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Action réservée au desktop.' });
  try { skillsStore.remove(req.user.id, req.params.name, skillProject(req)); res.json({ success: true }); } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
// POST /api/skills/install { source, scope: user|project, root } — a GitHub
// repository or folder, a SKILL.md link or a folder on this PC.
app.post('/api/skills/install', async (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Installation réservée au desktop.' });
  try {
    const installed = await skillsStore.install(req.user.id, req.body?.source, { project: skillProject(req), scope: req.body?.scope === 'project' ? 'project' : 'user', token: githubIntegration.token(req.user.id) || undefined });
    res.status(201).json({ installed });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
// Skills worth installing, and what a given repository offers.
app.get('/api/skills/catalog', async (req, res) => {
  try { res.json(await skillsStore.catalog(req.query.repo ? String(req.query.repo) : '', { token: githubIntegration.token(req.user.id) || undefined })); }
  catch (e) { res.status(e.status || 502).json({ error: e.message }); }
});

// Custom slash commands (Markdown files), for the IDE, the editor and the CLI.
function commandsProject(req) {
  const root = req.query.root || req.body?.root;
  if (!root) return undefined;
  try { return workspaceContext.agentRoot({ root: String(root) }, req.user); } catch { return undefined; }
}
app.get('/api/commands', (req, res) => {
  try {
    const commands = commandsStore.list(skillsStore.directory(req.user.id), commandsProject(req))
      .map(({ body, ...command }) => ({ ...command, file: command.file }));
    res.json({ commands, personalDir: commandsStore.personalDir(skillsStore.directory(req.user.id)) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/commands', (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Action réservée au desktop.' });
  try { res.status(201).json(commandsStore.create(skillsStore.directory(req.user.id), commandsProject(req), req.body?.name, { scope: req.body?.scope === 'user' ? 'user' : 'project', description: req.body?.description, body: req.body?.body })); }
  catch (e) { res.status(e.code === 'EEXIST' ? 409 : e.status || 400).json({ error: e.code === 'EEXIST' ? 'Cette commande existe déjà.' : e.message }); }
});

// /add-dir: folders the user adds to the agent's context for this chat.
function extraDirsPrompt(body) {
  const dirs = (Array.isArray(body.addDirs) ? body.addDirs : []).map(String)
    .filter((dir) => path.isAbsolute(dir) && (() => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } })()).slice(0, 10);
  return dirs.length ? `DOSSIERS SUPPLÉMENTAIRES (ajoutés par l’utilisateur avec /add-dir, à lire et modifier comme le projet, chemins absolus) :\n${dirs.map((dir) => `- ${dir}`).join('\n')}` : '';
}
// Hooks (/hooks): commands the agent runtime runs on its events. The user
// file applies to every project, the project file to that project only.
const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'AgentSpawn', 'AgentComplete', 'TaskCompleted', 'MemberIdle', 'SessionEnd'];
function hookFiles(req) {
  const project = commandsProject(req);
  return { user: path.join(skillsStore.directory(req.user.id), 'hooks.json'), ...(project ? { project: path.join(project, '.zaalis', 'hooks.json') } : {}) };
}
app.get('/api/hooks', (req, res) => {
  try {
    const files = hookFiles(req);
    const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
    res.json({ events: HOOK_EVENTS, files: Object.fromEntries(Object.entries(files).map(([scope, file]) => [scope, { path: file, content: read(file) }])) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/hooks', (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Action réservée au desktop.' });
  try {
    const file = hookFiles(req)[req.body?.scope === 'project' ? 'project' : 'user'];
    if (!file) throw Object.assign(new Error('Ouvrez un projet pour ses hooks.'), { status: 400 });
    const config = req.body?.config;
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Configuration de hooks invalide.');
    for (const [event, actions] of Object.entries(config)) {
      if (!HOOK_EVENTS.includes(event)) throw new Error(`Événement inconnu : ${event}`);
      if (!Array.isArray(actions) || actions.length > 32) throw new Error(`Liste invalide pour ${event}.`);
      for (const action of actions) {
        if (!action || typeof action.command !== 'string' || !action.command.trim() || action.command.length > 8192) throw new Error(`Commande invalide pour ${event}.`);
        for (const key of Object.keys(action)) if (!['command', 'timeout_ms', 'blocking'].includes(key)) throw new Error(`Champ inconnu « ${key} » dans ${event}.`);
      }
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
    res.json({ path: file });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

// File checkpoints (/rewind): taken before every agent turn on a project.
function checkpointRoot(req) {
  const root = commandsProject(req);
  if (!root) throw Object.assign(new Error('Aucun projet ouvert.'), { status: 400 });
  return root;
}
app.get('/api/checkpoints', async (req, res) => {
  try { res.json({ checkpoints: await fileCheckpoints.list(req.user.id, checkpointRoot(req), Math.min(100, Number(req.query.limit) || 30)) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.post('/api/checkpoints/preview', async (req, res) => {
  try { res.json({ changes: await fileCheckpoints.preview(req.user.id, checkpointRoot(req), String(req.body?.id || '')) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.post('/api/checkpoints/restore', async (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Action réservée au desktop.' });
  try { res.json(await fileCheckpoints.restore(req.user.id, checkpointRoot(req), String(req.body?.id || ''))); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.get('/api/skills', (req, res) => {
  try { res.json(skillsStore.list(req.user.id, skillProject(req))); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.post('/api/skills', (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Import réservé au desktop.' });
  try { res.status(201).json(skillsStore.import(req.user.id, req.body?.instructions)); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.put('/api/skills/:name', (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Action réservée au desktop.' });
  try { skillsStore.toggle(req.user.id, req.params.name, req.body?.enabled, skillProject(req)); res.json({ success: true }); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = {
  extraDirsPrompt,
};
