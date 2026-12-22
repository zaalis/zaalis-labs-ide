// @ts-check
'use strict';

// AI memory.

const workspaceContext = require('../../agent/workspace-context');

const { app } = require('./environment');
const { correctionMemory, laboratory } = require('./services');

// Persistent correction memory: account + project scope, desktop mutations only.
app.get('/api/memory', (req, res) => {
  try {
    const root = workspaceContext.agentRoot({root:req.query.root}, req.user);
    correctionMemory.importLaboratory(req.user.id, laboratory);
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const records = correctionMemory.list(req.user.id, root, req.query.q === undefined ? undefined : String(req.query.q));
    res.json({ settings: correctionMemory.settings(req.user.id, root), total: records.length, records: records.slice(offset, offset + 50) });
  } catch (error) { res.status(400).json({error:error.message}); }
});
app.post('/api/memory', (req, res) => {
  if(req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({error:'Modification réservée au desktop.'});
  try {
    const root = workspaceContext.agentRoot({root:req.body.root}, req.user), input = req.body;
    if(input.action === 'settings') return res.json({settings:correctionMemory.settings(req.user.id,root,input.settings)});
    if(input.action === 'delete') {correctionMemory.remove(req.user.id,root,input.id);return res.json({ok:true});}
    if(input.action !== 'save') return res.status(400).json({error:'Action mémoire inconnue.'});
    // Manual edits cannot invent or upgrade a verification status.
    const previous = input.id && correctionMemory.list(req.user.id,root).find(r=>r.id===input.id && r.sameProject);
    if(input.id && !previous) return res.status(404).json({error:'Mémoire inconnue dans ce projet.'});
    res.json({record:correctionMemory.save(req.user.id,root,{...input,status:previous?.status || 'note',source:previous?.source || 'manual',checks:previous?.checks || [],files:previous?.files || []})});
  } catch(error) {res.status(400).json({error:error.message});}
});
