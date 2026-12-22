// @ts-check
'use strict';

// Phone pairing and tunnel.

const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { tunnelRouteAllowed } = require('../../agent/tunnel-policy');
const platformRuntime = require('../../runtime/platform-runtime');

const { APP_DIR, DATA_DIR, PORT, TUNNEL_HEADER, TUNNEL_ORIGIN_TOKEN, app, errorJournal } = require('./environment');
const { SESSION_SECRET, loadUsers, parseCookies, safeEqual } = require('./accounts');

// QR generation for the phone remote-control pairing. Guarded so a missing
// install never prevents the server from booting.
let QRCode = null;
try { QRCode = require('qrcode'); } catch { /* optional: the address is shown as text */ }
// ---------------------------------------------------------------------------
// REMOTE CONTROL — pair a phone to this PC over a Cloudflare quick tunnel
// ---------------------------------------------------------------------------
// The desktop user starts it -> we boot `cloudflared`, which opens a public
// HTTPS URL forwarding to this local server. A signed pairing token in the QR
// lets the phone authenticate. The mobile session is restricted to chat
// endpoints only (never files/exec). Stopping (from PC or phone) kills the
// tunnel and bumps an epoch so every outstanding mobile token is invalid.
const MOBILE_COOKIE = 'zaalis_mobile';
let cfProc = null;        // cloudflared child process
let cfUrl = null;         // https://xxx.trycloudflare.com (null when down)
let cfStartedAt = 0;
let cfStarting = null;    // in-flight start promise (dedupe concurrent starts)
// The epoch survives restarts: a phone revoked by "stop" stays revoked, and a
// paired phone keeps its session when the IDE restarts.
const MOBILE_EPOCH_FILE = path.join(DATA_DIR, 'mobile-epoch');
let mobileEpoch = (() => { try { const n = parseInt(fs.readFileSync(MOBILE_EPOCH_FILE, 'utf8'), 10); return Number.isSafeInteger(n) && n > 0 ? n : 1; } catch { return 1; } })();
function bumpMobileEpoch() { mobileEpoch++; try { fs.writeFileSync(MOBILE_EPOCH_FILE, String(mobileEpoch)); } catch (error) { errorJournal.record({ source: 'remote', code: 'epoch_not_saved', message: 'La déconnexion des téléphones n’a pas pu être enregistrée : elle pourrait ne pas survivre au redémarrage.', detail: error.message }); } }
let tunnelWanted = false;   // true between a user "start" and "stop"
let tunnelRestartTimer = null, tunnelRestarts = 0;
let tunnelProxy = null;
let tunnelProxyPort = 0;

function cloudflaredPath() {
  if (process.platform !== 'win32') {
    for (const file of [path.join(APP_DIR, 'cloudflared'), path.join(APP_DIR, 'native', 'cloudflared'), '/usr/local/bin/cloudflared', '/usr/bin/cloudflared']) if (fs.existsSync(file)) return platformRuntime.executable(file);
    return 'cloudflared';
  }
  const candidates = [
    path.join(APP_DIR, 'cloudflared.exe'),          // next to the packaged app
    path.join(APP_DIR, 'native', 'cloudflared.exe'), // dev (repo root)
  ];
  for (const p of candidates) { try { if (fs.existsSync(p)) return p; } catch { /* try the next candidate */ } }
  return 'cloudflared'; // last resort: rely on PATH
}

function makeMobileToken(userId) {
  const payload = userId + '|' + mobileEpoch;
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update('mobile:' + payload).digest('hex');
  return Buffer.from(payload).toString('base64url') + '.' + sig;
}
function verifyMobileToken(token) {
  if (!token || !token.includes('.')) return null;
  const idx = token.lastIndexOf('.');
  const payloadB64 = token.slice(0, idx), sig = token.slice(idx + 1);
  let payload;
  try { payload = Buffer.from(payloadB64, 'base64url').toString('utf8'); } catch { return null; }
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update('mobile:' + payload).digest('hex');
  if (!safeEqual(sig, expected)) return null;
  const [uid, epoch] = payload.split('|');
  if (parseInt(epoch, 10) !== mobileEpoch) return null; // revoked by a stop
  return uid;
}
function mobileUser(req) {
  const uid = verifyMobileToken(parseCookies(req)[MOBILE_COOKIE]);
  if (!uid) return null;
  return loadUsers().find((u) => u.id === uid) || null;
}
// Endpoints an internet-facing mobile session may call. Everything else
// (files, exec, grep, glob, gitdiff, tunnel start, profile…) stays desktop-only.
function ensureTunnelProxy() {
  if (tunnelProxy && tunnelProxyPort) return Promise.resolve(tunnelProxyPort);
  return new Promise((resolve, reject) => {
    const proxy = http.createServer((incoming, outgoing) => {
      let parsed;
      try { parsed = new URL(incoming.url || '/', 'http://tunnel.invalid'); }
      catch { outgoing.writeHead(400).end(); return; }
      if (!tunnelRouteAllowed(incoming.method, parsed.pathname)) {
        outgoing.writeHead(403, { 'content-type': 'application/json' });
        outgoing.end(JSON.stringify({ error: 'Action indisponible via le tunnel.' }));
        return;
      }
      const headers = {
        ...incoming.headers,
        host: `127.0.0.1:${PORT}`,
        [TUNNEL_HEADER]: TUNNEL_ORIGIN_TOKEN,
      };
      delete headers.connection;
      const upstream = http.request({
        host: '127.0.0.1', port: PORT, method: incoming.method,
        path: incoming.url, headers,
      }, (response) => {
        outgoing.writeHead(response.statusCode || 502, response.headers);
        response.pipe(outgoing);
      });
      upstream.on('error', () => {
        if (!outgoing.headersSent) outgoing.writeHead(502, { 'content-type': 'application/json' });
        outgoing.end(JSON.stringify({ error: 'Tunnel local indisponible.' }));
      });
      incoming.pipe(upstream);
    });
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', () => {
      const address = proxy.address();
      if (!address || typeof address === 'string') {
        proxy.close();
        reject(new Error('Port proxy tunnel invalide.'));
        return;
      }
      tunnelProxy = proxy;
      tunnelProxyPort = address.port;
      resolve(tunnelProxyPort);
    });
  });
}

function stopTunnel() {
  tunnelWanted = false;
  if (tunnelRestartTimer) { clearTimeout(tunnelRestartTimer); tunnelRestartTimer = null; }
  bumpMobileEpoch();                   // every paired phone is now logged out
  if (cfProc) { try { cfProc.kill(); } catch { /* already stopped */ } }
  if (tunnelProxy) { try { tunnelProxy.close(); } catch { /* already stopped */ } }
  tunnelProxy = null; tunnelProxyPort = 0;
  cfProc = null; cfUrl = null; cfStartedAt = 0; cfStarting = null;
}

function startTunnel() {
  if (cfUrl) return Promise.resolve(cfUrl);
  if (cfStarting) return cfStarting;
  cfStarting = ensureTunnelProxy().then((proxyPort) => new Promise((resolve, reject) => {
    let settled = false, proc;
    try {
      proc = spawn(cloudflaredPath(),
        ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${proxyPort}`],
        { windowsHide: true });
    } catch (e) { cfStarting = null; return reject(e); }
    cfProc = proc;
    const onData = (buf) => {
      const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (m && !settled) { settled = true; cfUrl = m[0]; cfStartedAt = Date.now(); resolve(cfUrl); }
    };
    proc.stdout && proc.stdout.on('data', onData);
    proc.stderr && proc.stderr.on('data', onData);
    proc.on('error', (e) => { if (!settled) { settled = true; cfStarting = null; cfProc = null; reject(e); } });
    proc.on('exit', () => {
      if (!settled) { settled = true; cfStarting = null; cfProc = null; reject(new Error('cloudflared exited')); }
      else {
        // Tunnel died after being up: restart it while the user still wants it.
        // Paired phones keep their token; only the public address can change.
        cfUrl = null; cfProc = null; cfStarting = null;
        if (tunnelWanted && !tunnelRestartTimer) {
          const delay = Math.min(30000, 1000 * 2 ** Math.min(tunnelRestarts++, 5));
          tunnelRestartTimer = setTimeout(() => { tunnelRestartTimer = null; startTunnel().then(() => { tunnelRestarts = 0; }, () => {}); }, delay);
        }
      }
    });
    setTimeout(() => {
      if (!settled) { settled = true; try { proc.kill(); } catch { /* already stopped */ } cfStarting = null; cfProc = null; reject(new Error('Tunnel timeout (30s)')); }
    }, 30000);
  }));
  return cfStarting;
}

// POST /api/remote/start (desktop only) -> { url, qr, since }
app.post('/api/remote/start', async (req, res) => {
  if (req.isMobile) return res.status(403).json({ error: 'Indisponible en mode mobile.' });
  if (!QRCode) return res.status(500).json({ error: 'Module QR indisponible (npm install qrcode).' });
  try {
    tunnelWanted = true;
    const url = await startTunnel();
    const token = makeMobileToken(req.user.id);
    const pairUrl = `${url}/m?t=${encodeURIComponent(token)}`;
    const qr = await QRCode.toDataURL(pairUrl, { margin: 4, width: 320, color: { dark: '#0a0a0c', light: '#ffffff' } });
    res.json({ url: pairUrl, qr, since: cfStartedAt });
  } catch (e) {
    stopTunnel();
    res.status(500).json({ error: e.message || 'Échec du démarrage du tunnel.' });
  }
});

// POST /api/remote/stop (desktop or phone) — kills the tunnel + revokes tokens.
// Reply FIRST, then tear the tunnel down a moment later, so a phone stopping its
// own session still receives the confirmation before its link drops.
app.post('/api/remote/stop', (req, res) => {
  res.json({ success: true });
  setTimeout(stopTunnel, 400);
});

// GET /api/remote/status -> { active, since }
app.get('/api/remote/status', (req, res) => { res.json({ active: !!cfUrl, since: cfStartedAt }); });

// GET /m — pairing entry + mobile app shell (public; not under the /api gate).
// With ?t=<token>: validate, drop the mobile cookie, redirect to a clean /m.
app.get('/m', (req, res) => {
  const t = req.query.t;
  if (t) {
    const uid = verifyMobileToken(String(t));
    if (uid) {
      const secure = (req.headers['x-forwarded-proto'] === 'https') ? ' Secure;' : '';
      res.setHeader('Set-Cookie', `${MOBILE_COOKIE}=${String(t)}; HttpOnly; SameSite=Lax; Path=/;${secure} Max-Age=604800`);
      return res.redirect('/m');
    }
    // invalid/expired -> fall through; the app shows a "not paired" screen
  }
  res.sendFile(path.join(APP_DIR, 'interface', 'mobile', 'index.html'));
});

module.exports = {
  mobileUser,
  get cfProc() { return cfProc; },
};
