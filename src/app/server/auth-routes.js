// @ts-check
'use strict';

// Sign-up, sign-in and password reset.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const requestGuard = require('../request-guard');
const passwordReset = require('../../services/password-reset');

const { DATA_DIR, PORT, app, errorJournal } = require('./environment');
const {
  EMAIL_RE, NAME_RE, cleanName, clearSessionCookie, currentUser, hashPassword, loadUsers, makeToken, safeEqual, saveUsers,
  setSessionCookie,
} = require('./accounts');
const { openInExternalBrowser } = require('./web-tools');

const loginLimiter = requestGuard.createLoginLimiter();
app.post('/api/auth/register', (req, res) => {
  const { email, password } = req.body || {};
  const firstName = cleanName(req.body && req.body.firstName);
  const lastName = cleanName(req.body && req.body.lastName);
  const emailNorm = String(email || '').trim().toLowerCase();
  // The sign-up form always sends both names (and enforces the strong
  // password rule). Older clients (CLI, scripts) may omit them: accepted, but
  // a name that is sent must be valid.
  const named = !!(firstName || lastName);
  if (named && !NAME_RE.test(firstName)) return res.status(400).json({ error: 'Indiquez votre prénom (lettres, espaces, tirets ou apostrophes).' });
  if (named && !NAME_RE.test(lastName)) return res.status(400).json({ error: 'Indiquez votre nom (lettres, espaces, tirets ou apostrophes).' });
  if (!EMAIL_RE.test(emailNorm)) return res.status(400).json({ error: 'Adresse email invalide.' });
  if (named) {
    const weak = passwordReset.passwordProblem(password);
    if (weak) return res.status(400).json({ error: weak });
  } else if (String(password || '').length < 6) return res.status(400).json({ error: 'Mot de passe trop court (6 caracteres minimum).' });

  const users = loadUsers();
  if (users.some((u) => u.email === emailNorm)) return res.status(409).json({ error: 'Un compte existe deja avec cet email.' });

  const salt = crypto.randomBytes(16).toString('hex');
  const user = {
    id: crypto.randomUUID(),
    email: emailNorm,
    salt,
    hash: hashPassword(password, salt),
    createdAt: new Date().toISOString(),
    profile: {
      pseudo: firstName || emailNorm.split('@')[0],
      ...(named ? { firstName, lastName } : {}),
      photo: ''
    }
  };
  users.push(user);
  saveUsers(users);
  setSessionCookie(res, makeToken(user.id));
  res.json({ email: user.email, profile: user.profile });
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const emailNorm = String(email || '').trim().toLowerCase();
  const wait = loginLimiter.retryAfter(emailNorm);
  if (wait) {
    res.setHeader('Retry-After', String(wait));
    return res.status(429).json({ error: `Trop de tentatives. Réessayez dans ${wait} secondes.` });
  }
  const user = loadUsers().find((u) => u.email === emailNorm);
  // Always compute a hash to keep timing similar whether or not the user exists.
  const candidate = hashPassword(password || '', user ? user.salt : 'x'.repeat(32));
  if (!user || !safeEqual(candidate, user.hash)) {
    loginLimiter.fail(emailNorm);
    return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });
  }
  loginLimiter.success(emailNorm);
  // Remember the last login (used by the zaalis browser bridge to pick which
  // account to answer for when no IDE session has been seen yet).
  try {
    const users = loadUsers();
    const i = users.findIndex((u) => u.id === user.id);
    if (i >= 0) { users[i].lastLoginAt = new Date().toISOString(); saveUsers(users); }
  } catch { /* only a hint for the browser bridge: signing in must not fail for it */ }
  require('./app-bridges').lastActiveUserId = user.id;
  setSessionCookie(res, makeToken(user.id, user.sessionEpoch || 0));
  res.json({ email: user.email, profile: user.profile || { pseudo: user.email.split('@')[0], photo: '' } });
});

app.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(res);
  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// PASSWORD RESET (in the browser of this PC)
// ---------------------------------------------------------------------------
// No e-mail: the IDE opens a temporary page in the default browser of this
// computer. Accounts and the server are local to this PC, so whoever can use
// it can already reach the data; the page is single-use and expires.
const RESET_LINK_FILE = path.join(DATA_DIR, 'reinitialiser-mot-de-passe.html');
function resetLink(token, language) {
  const query = language === 'en' ? '?lang=en' : '';
  return `http://127.0.0.1:${PORT}/reset-password.html${query}#token=${token}`;
}

app.post('/api/auth/password-reset/request', (req, res) => {
  if (req.isTunnel) return res.status(403).json({ error: 'Réinitialisation disponible uniquement sur ce PC.' });
  const emailNorm = String((req.body && req.body.email) || '').trim().toLowerCase();
  if (!EMAIL_RE.test(emailNorm)) return res.status(400).json({ error: 'Adresse email invalide.' });
  const users = loadUsers();
  const user = users.find((u) => u.email === emailNorm);
  if (!user) return res.status(404).json({ error: 'Aucun compte n’utilise cette adresse sur cet ordinateur.' });
  const previous = user.passwordReset;
  if (previous && Date.now() - Number(previous.requestedAt || 0) < passwordReset.RESEND_DELAY_MS) {
    return res.status(429).json({ error: 'Une fenêtre de réinitialisation vient d’être ouverte. Patientez quelques secondes avant d’en demander une autre.' });
  }
  // A new request replaces the previous link.
  const { token, record } = passwordReset.createToken();
  user.passwordReset = record;
  saveUsers(users);
  const url = resetLink(token, req.body?.language);
  const opened = process.env.ZAALIS_NO_EXTERNAL_BROWSER === '1' ? false : openInExternalBrowser(url);
  if (!opened) {
    errorJournal.record({ source: 'password-reset', code: 'browser_not_opened', message: 'Le navigateur du PC n’a pas pu être ouvert automatiquement.', userId: user.id });
    // Never hand the link to the caller: whoever reaches this route would own
    // the account. Only someone with access to this PC's files can open it.
    passwordReset.writeLinkFile(RESET_LINK_FILE, url);
    return res.json({ ok: true, opened: false, file: RESET_LINK_FILE, message: 'Le navigateur n’a pas pu s’ouvrir. Double-cliquez sur ce fichier pour choisir un nouveau mot de passe (valable 30 minutes) :' });
  }
  res.json({ ok: true, opened: true, message: 'Une fenêtre vient de s’ouvrir dans votre navigateur : choisissez-y votre nouveau mot de passe (valable 30 minutes).' });
});
app.post('/api/auth/password-reset/check', (req, res) => {
  const user = passwordReset.findByToken(loadUsers(), req.body && req.body.token);
  if (!user) return res.status(410).json({ error: 'Ce lien a expiré ou a déjà servi. Recommencez depuis « Mot de passe oublié ? » dans zaalis IDE.' });
  res.json({ ok: true, email: user.email, expiresAt: user.passwordReset.expiresAt });
});
app.post('/api/auth/password-reset/confirm', (req, res) => {
  const users = loadUsers();
  const user = passwordReset.findByToken(users, req.body && req.body.token);
  if (!user) return res.status(410).json({ error: 'Ce lien a expiré ou a déjà servi. Recommencez depuis « Mot de passe oublié ? » dans zaalis IDE.' });
  const password = String((req.body && req.body.password) || '');
  const weak = passwordReset.passwordProblem(password);
  if (weak) return res.status(400).json({ error: weak });
  user.salt = crypto.randomBytes(16).toString('hex');
  user.hash = hashPassword(password, user.salt);
  delete user.passwordReset;
  // Every open session of this account ends: the IDE asks to sign in again.
  user.sessionEpoch = (Number(user.sessionEpoch) || 0) + 1;
  user.passwordChangedAt = new Date().toISOString();
  saveUsers(users);
  fs.rmSync(RESET_LINK_FILE, { force: true });
  errorJournal.record({ source: 'password-reset', code: 'password_changed', message: 'Mot de passe réinitialisé.', userId: user.id });
  res.json({ ok: true, message: 'Votre mot de passe a été modifié. Vous pouvez vous connecter dans zaalis IDE.' });
});

app.get('/api/auth/me', (req, res) => {
  // Status check: always 200 so the browser console isn't polluted with a 401.
  const user = req.isTunnel ? require('./remote-control').mobileUser(req) : currentUser(req);
  res.json({
    authenticated: !!user,
    email: user ? user.email : null,
    profile: user ? (user.profile || { pseudo: user.email.split('@')[0], photo: '' }) : null
  });
});
