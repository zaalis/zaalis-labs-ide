// @ts-check
'use strict';

// Integrated terminal sessions.

const os = require('os');
const workspaceContext = require('../../agent/workspace-context');

const { app } = require('./environment');
const { terminalManager } = require('./services');
const { sharedConfigForUser } = require('./shared-config');

app.post('/api/terminal/sessions', (req, res) => {
  try {
    if (req.isMobile || req.isBrowser) return res.status(403).json({ error: 'Terminal indisponible dans ce mode.' });
    const cwd = workspaceContext.agentRoot({ root: req.body?.cwd || os.homedir() }, req.user);
    const profileId = sharedConfigForUser(req.user).terminalProfile;
    const session = terminalManager.create({ userId: req.user.id, cwd, profileId, origin: 'user' });
    res.json(terminalManager.snapshot(session));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/terminal/sessions/:id', (req, res) => {
  const session = terminalManager.get(String(req.params.id || ''), req.user.id);
  if (!session) return res.status(404).json({ error: 'Terminal introuvable.' });
  res.json(terminalManager.snapshot(session));
});

app.get('/api/terminal/sessions/:id/stream', (req, res) => {
  const session = terminalManager.get(String(req.params.id || ''), req.user.id);
  if (!session) return res.status(404).end();
  res.setHeader('Content-Type', 'text/event-stream'); res.setHeader('Cache-Control', 'no-cache'); res.setHeader('Connection', 'keep-alive');
  const write = (event, value) => { try { res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`); } catch { /* the client has disconnected */ } };
  write('snapshot', terminalManager.snapshot(session));
  const onData = (data) => write('data', data);
  const onExit = (data) => { write('exit', data); try { res.end(); } catch { /* the client has disconnected */ } };
  session.events.on('data', onData); session.events.once('exit', onExit);
  req.on('close', () => { session.events.removeListener('data', onData); session.events.removeListener('exit', onExit); });
});

app.post('/api/terminal/sessions/:id/input', (req, res) => {
  try {
    const session = terminalManager.get(String(req.params.id || ''), req.user.id);
    if (!session) return res.status(404).json({ error: 'Terminal introuvable.' });
    terminalManager.write(session, String(req.body && req.body.data || '').slice(0, 16000)); res.json({ ok: true });
  } catch (err) { res.status(409).json({ error: err.message }); }
});

app.post('/api/terminal/sessions/:id/resize', (req, res) => {
  const session = terminalManager.get(String(req.params.id || ''), req.user.id);
  if (!session) return res.status(404).json({ error: 'Terminal introuvable.' });
  terminalManager.resize(session, req.body && req.body.cols, req.body && req.body.rows); res.json({ ok: true });
});

app.delete('/api/terminal/sessions/:id', (req, res) => {
  const session = terminalManager.get(String(req.params.id || ''), req.user.id);
  if (!session) return res.status(404).json({ error: 'Terminal introuvable.' });
  terminalManager.close(session); res.json({ ok: true });
});
