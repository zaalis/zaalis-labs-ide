// @ts-check
'use strict';

// Virtual machines and laboratory.

const path = require('path');
const workspaceContext = require('../../agent/workspace-context');

const { app } = require('./environment');
const { laboratory, terminalManager, vmManager } = require('./services');

// ---------------------------------------------------------------------------
// INTEGRATED TERMINAL — persistent interactive shell sessions
// ---------------------------------------------------------------------------
// Sessions are scoped to a logged-in user and bound to the project folder that
// user selected.  Never exposed to the phone remote or the browser bridge.
app.use('/api/vm', (req, res, next) => {
  if (req.isMobile || req.isBrowser || req.isTunnel) return res.status(403).json({ error: 'VM réservées au desktop.' });
  next();
});
app.get('/api/vm/laboratory', (req,res) => {
  try { res.json({experiments:laboratory.list(req.user.id)}); } catch(e){res.status(400).json({error:e.message});}
});
app.post('/api/vm/laboratory', async (req,res) => {
  try { const root=['run','recall','apply'].includes(req.body?.action) ? workspaceContext.agentRoot({root:req.body.root},req.user) : null;
    res.json(await laboratory.action(req.user.id,req.body||{},root)); } catch(e){res.status(400).json({error:e.message});}
});
app.get('/api/vm/laboratory/:id/artifacts/:artifact', (req,res) => {
  try {const a=laboratory.artifact(req.user.id,req.params.id,req.params.artifact);res.download(a.file,path.basename(a.artifact.path),{dotfiles:'allow'});}catch(e){res.status(404).json({error:e.message});}
});
app.get('/api/vm/laboratory/:id/evidence/:log', (req,res) => {
  try {res.download(laboratory.evidence(req.user.id,req.params.id,req.params.log),req.params.log,{dotfiles:'allow'});} catch(e){res.status(404).json({error:e.message});}
});
app.get('/api/vm', async (req, res) => {
  try { res.json({ capabilities: await vmManager.capabilities(), machines: vmManager.list(req.user.id) }); }
  catch (error) { res.status(500).json({ error: error.message }); }
});
app.post('/api/vm/action', async (req, res) => {
  try { res.json(await vmManager.action(req.user.id, req.body || {}, terminalManager, ['import_project', 'create', 'reset'].includes(req.body?.action) && req.body?.root ? workspaceContext.agentRoot({ root: req.body.root }, req.user) : null)); }
  catch (error) { res.status(400).json({ error: error.message }); }
});
app.post('/api/vm/activate-sandbox', async (req, res) => {
  try { res.json(await vmManager.activate()); } catch (error) { res.status(400).json({ error: error.message }); }
});
app.post('/api/vm/activate-linux', async (req,res) => {
  try { res.json(await vmManager.activate('linux')); } catch(error){res.status(400).json({error:error.message});}
});
// SSH hosts are registered and verified by the user only; the agent can list
// and pick them, never add one.
app.get('/api/vm/ssh-hosts', (req, res) => { try { res.json({ hosts: vmManager.sshHosts.list(req.user.id) }); } catch (e) { res.status(400).json({ error: e.message }); } });
app.post('/api/vm/ssh-hosts', (req, res) => { try { res.status(201).json({ host: vmManager.sshHosts.add(req.user.id, req.body || {}) }); } catch (e) { res.status(400).json({ error: e.message }); } });
app.delete('/api/vm/ssh-hosts/:id', (req, res) => { try { vmManager.sshHosts.remove(req.user.id, req.params.id); res.json({ success: true }); } catch (e) { res.status(400).json({ error: e.message }); } });
app.post('/api/vm/ssh-hosts/:id/verify', async (req, res) => { try { res.json({ host: await vmManager.sshHosts.verify(req.user.id, req.params.id) }); } catch (e) { res.status(400).json({ error: e.message }); } });
app.post('/api/vm/:id/terminal', async (req, res) => {
  try { res.json(await vmManager.terminal(vmManager.get(req.params.id, req.user.id), terminalManager)); }
  catch (error) { res.status(400).json({ error: error.message }); }
});
app.get('/api/vm/:id/artifacts/:artifact', (req,res) => {
  try { const session=vmManager.get(req.params.id,req.user.id); const artifact=session.artifacts?.find(item=>item.id===req.params.artifact); if(!artifact)return res.status(404).json({error:'Résultat inconnu.'}); res.download(artifact.path,artifact.name,{dotfiles:'allow'}); }
  catch(error){res.status(400).json({error:error.message});}
});
