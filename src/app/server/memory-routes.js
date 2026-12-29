// @ts-check
'use strict';

// AI memory: corrections of a project, and the errors solved anywhere in the IDE.

const workspaceContext = require('../../agent/workspace-context');

const { app } = require('./environment');
const { correctionMemory, laboratory } = require('./services');

// No project: the memory of the whole IDE.
const scopeRoot = (req, root) => (root ? workspaceContext.agentRoot({ root: String(root) }, req.user) : null);
const settingsFor = (user, root) => ({ ...correctionMemory.settings(user, root), global: correctionMemory.settings(user, null) });

app.get('/api/memory', (req, res) => {
  try {
    const root = scopeRoot(req, req.query.root);
    correctionMemory.importLaboratory(req.user.id, laboratory);
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const all = correctionMemory.list(req.user.id, root, req.query.q === undefined ? undefined : String(req.query.q));
    const records = req.query.kind === 'lesson' ? all.filter((record) => record.kind === 'lesson') : all;
    res.json({ settings: settingsFor(req.user.id, root), total: records.length, lessons: all.filter((record) => record.kind === 'lesson').length, records: records.slice(offset, offset + 50) });
  } catch (error) { res.status(400).json({ error: error.message }); }
});
app.post('/api/memory', (req, res) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'Modification réservée au desktop.' });
  try {
    const input = req.body, root = scopeRoot(req, input.root);
    if (input.action === 'settings') {
      if (input.scope === 'global') correctionMemory.settings(req.user.id, null, input.settings);
      else correctionMemory.settings(req.user.id, root, input.settings);
      return res.json({ settings: settingsFor(req.user.id, root) });
    }
    if (input.action === 'delete') { correctionMemory.remove(req.user.id, root, input.id); return res.json({ ok: true }); }
    if (input.action !== 'save') return res.status(400).json({ error: 'Action mémoire inconnue.' });
    // Manual edits cannot invent or upgrade a verification status.
    const previous = input.id && correctionMemory.list(req.user.id, root).find((record) => record.id === input.id && (!root || record.sameProject || record.kind === 'lesson'));
    if (input.id && !previous) return res.status(404).json({ error: 'Mémoire inconnue dans ce projet.' });
    const { problem, summary, cause, shared } = input;
    const kept = { status: previous?.status || 'note', source: previous?.source || 'manual', checks: previous?.checks || [], files: previous?.files || [] };
    const record = correctionMemory.save(req.user.id, root, { id: input.id || undefined, problem, summary, cause, shared, ...kept,
      // A note written without a project belongs to the whole IDE.
      ...(!previous && !root ? { kind: 'lesson' } : {}) });
    if (!record) return res.status(409).json({ error: 'La mémoire est désactivée : activez-la pour enregistrer une note.' });
    res.json({ record });
  } catch (error) { res.status(400).json({ error: error.message }); }
});
