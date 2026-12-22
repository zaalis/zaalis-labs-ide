// @ts-check
'use strict';

// « Mac de compilation » : association, builds, agreements. Only the IDE and
// the terminal of this PC may use these routes, never a phone or a browser.

const fs = require('fs');
const { spawn } = require('child_process');
const workspaceContext = require('../../agent/workspace-context');
const platformRuntime = require('../../runtime/platform-runtime');
const { describe } = require('../../mac-build/errors');

let QRCode = null;
try { QRCode = require('qrcode'); } catch { /* optional: the address is shown as text */ }

const { app } = require('./environment');
const { macBuilds } = require('./services');

app.use('/api/mac-build', (req, res, next) => {
  if (req.isMobile || req.isBrowser || req.isTunnel || req.isCodestrale) return res.status(403).json({ error: 'Mac de compilation : réservé à Zaalis IDE sur ce PC.' });
  next();
});

const folder = (req, value) => (value ? workspaceContext.agentRoot({ root: String(value) }, req.user) : '');
// Every answer has the same shape: the state of the user's Mac, or an error
// with what to do about it.
const route = (work) => async (req, res) => {
  try { const value = await work(macBuilds.user(req.user.id), req, res); if (!res.headersSent) res.json(value === undefined ? { success: true } : value); }
  catch (error) { const { message, ...rest } = describe(error); if (!res.headersSent) res.status(error.status || 400).json({ error: message, ...rest }); }
};

app.get('/api/mac-build', route((shop, req) => shop.view(folder(req, req.query.root))));
app.get('/api/mac-build/scan', route((shop) => shop.scan()));
app.post('/api/mac-build/inspect', route((shop, req) => shop.inspect(req.body || {})));
app.post('/api/mac-build/macs', route((shop, req) => { const { address, port, user, hostKey, password, host } = req.body || {}; return shop.associate({ address, port, user, hostKey, password, host }); }));
// The Mac assistant: its address and QR code, then the six digits.
async function pairing(shop) {
  const view = shop.pairingView();
  if (view.share) view.share.qr = QRCode && view.share.urls[0] ? await QRCode.toDataURL(view.share.urls[0], { margin: 4, width: 240, color: { dark: '#0a0a0c', light: '#ffffff' } }).catch(() => '') : '';
  return view;
}
app.get('/api/mac-build/assistant', route((shop) => pairing(shop)));
app.post('/api/mac-build/assistant', route(async (shop) => { await shop.share(); return pairing(shop); }));
app.delete('/api/mac-build/assistant', route((shop) => { shop.stopSharing(); shop.stopPairing(); }));
app.post('/api/mac-build/assistant/pair', route((shop, req) => shop.pair(req.body || {})));
app.post('/api/mac-build/assistant/confirm', route((shop, req) => shop.confirmPairing(req.body?.code)));
app.delete('/api/mac-build/macs/:id', route((shop, req) => shop.dissociate(req.params.id, { force: req.query.force === '1' })));
app.post('/api/mac-build/macs/:id/select', route((shop, req) => shop.select(req.params.id)));
app.post('/api/mac-build/macs/:id/check', route(async (shop, req) => { await shop.presence(shop.mac(req.params.id)).retry(); }));
app.put('/api/mac-build/settings', route((shop, req) => shop.configure(req.body || {})));
app.put('/api/mac-build/project', route((shop, req) => shop.setProject(folder(req, req.body?.root), req.body || {})));
app.delete('/api/mac-build/project/approvals', route((shop, req) => shop.forgetApprovals(folder(req, req.query.root))));
app.post('/api/mac-build/project/ignore', route((shop, req) => shop.setIgnore(folder(req, req.body?.root), req.body?.yes === true)));
app.post('/api/mac-build/builds', route(async (shop, req) => shop.describeRun(await shop.request(folder(req, req.body?.root), { choice: String(req.body?.choice || '') }))));
app.post('/api/mac-build/builds/:id/stop', route((shop, req) => shop.stop(req.params.id)));
app.get('/api/mac-build/builds/:id/log', route((shop, req) => ({ text: shop.log(req.params.id) })));
app.get('/api/mac-build/builds/:id/repair', route((shop, req) => shop.repair(req.params.id)));
app.post('/api/mac-build/builds/:id/open', route((shop, req) => {
  const { output } = shop.run(req.params.id);
  if (!output || !fs.existsSync(output)) throw Object.assign(new Error('Ce dossier n’existe plus.'), { status: 404 });
  // The answer of explorer.exe means nothing: it is 1 even when it opens.
  if (process.platform === 'win32') spawn('explorer.exe', [output], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  else platformRuntime.openExternal(output);
  return { path: output };
}));
app.post('/api/mac-build/questions/:id', route((shop, req) => shop.answer(req.params.id, String(req.body?.answer || ''), String(req.body?.digest || ''))));

// The live state. While a window shows a project, that project may start
// builds on its own (see Workshop.tick).
app.get('/api/mac-build/stream', async (req, res) => {
  let shop, root;
  try { shop = macBuilds.user(req.user.id); root = folder(req, req.query.root); } catch (error) { return res.status(400).json({ error: error.message }); }
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8'); res.setHeader('Cache-Control', 'no-cache'); res.setHeader('Connection', 'keep-alive');
  const write = (event, value) => { try { res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`); } catch { /* the client has disconnected */ } };
  // One view at a time; changes that arrive meanwhile give one more.
  let busy = false, again = false;
  const send = async () => {
    if (busy) { again = true; return; }
    busy = true;
    try { do { again = false; write('view', await shop.view(root)); } while (again); } catch (error) { write('problem', describe(error)); } finally { busy = false; }
  };
  const on = { change: send, log: (value) => write('log', value), alert: (value) => write('alert', value), finished: (run) => write('finished', shop.describeRun(run)) };
  for (const [name, listener] of Object.entries(on)) shop.events.on(name, listener);
  const closed = shop.opened(root);
  const beat = setInterval(() => write('beat', {}), 25000);
  req.on('close', () => { clearInterval(beat); closed(); for (const [name, listener] of Object.entries(on)) shop.events.removeListener(name, listener); });
  await send();
  macBuilds.tick();
});
