// @ts-check
'use strict';

// Every /api route after this one needs a session.

const { mobileAllowed } = require('../../agent/tunnel-policy');

const { app } = require('./environment');
const { currentUser } = require('./accounts');
const { browserAllowed, browserUser, codestraleAllowed, codestraleUser } = require('./app-bridges');

// ---------------------------------------------------------------------------
// AUTH GUARD — every other /api/* route requires a valid session
// ---------------------------------------------------------------------------
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth/') || req.path === '/check-update') return next();
  const user = req.isTunnel ? null : currentUser(req);
  if (user) { require('./app-bridges').lastActiveUserId = user.id; req.user = user; return next(); }
  // Phone remote-control session: a signed pairing cookie, restricted to a safe
  // subset of endpoints (chat only — never files/exec/tunnel-start).
  const mUser = require('./remote-control').mobileUser(req);
  if (mUser) {
    if (!mobileAllowed(req.method, req.path)) return res.status(403).json({ error: 'Action indisponible en mode mobile.' });
    req.user = mUser;
    req.isMobile = true;
    return next();
  }
  // zaalis browser bridge: shared local secret, chat endpoints only.
  const bUser = browserUser(req);
  if (bUser) {
    if (!browserAllowed(req.path)) return res.status(403).json({ error: 'Action indisponible pour le navigateur.' });
    req.user = bUser;
    req.isBrowser = true;
    return next();
  }
  // codestrale bridge: shared local secret, agent endpoints only.
  const cUser = codestraleUser(req);
  if (cUser) {
    if (!codestraleAllowed(req.path)) return res.status(403).json({ error: 'Action indisponible pour codestrale.' });
    req.user = cUser;
    req.isCodestrale = true;
    return next();
  }
  return res.status(401).json({ error: 'Authentification requise.' });
});
