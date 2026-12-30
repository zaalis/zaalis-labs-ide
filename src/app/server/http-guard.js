// @ts-check
'use strict';

// Local-only access, body limits and static files.

const express = require('express');
const path = require('path');
const { tunnelRouteAllowed } = require('../../agent/tunnel-policy');
const requestGuard = require('../request-guard');

const { APP_DIR, TUNNEL_HEADER, TUNNEL_ORIGIN_TOKEN, app } = require('./environment');
const { safeEqual } = require('./accounts');
const { hasBridgeSecret } = require('./app-bridges');

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

// Do not advertise the framework.
app.disable('x-powered-by');

// The listener accepts IPv4 and IPv6 connections without an explicit bind
// address. This HTTP guard rejects non-loopback callers before serving data.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

app.use((req, res, next) => {
  const remote = req.socket.remoteAddress;
  if (!LOOPBACK.has(remote)) {
    return res.status(403).json({ error: 'Forbidden: local access only' });
  }
  const tunnelMarker = String(req.headers[TUNNEL_HEADER] || '');
  if (tunnelMarker && !safeEqual(tunnelMarker, TUNNEL_ORIGIN_TOKEN)) {
    return res.status(403).json({ error: 'Forbidden: invalid tunnel origin' });
  }
  req.isTunnel = !!tunnelMarker;
  // A web page in the user's browser also connects from this PC: check which
  // site is talking. The tunnel has its own secret marker, verified above.
  if (!req.isTunnel && requestGuard.refusal(req.headers, { trusted: hasBridgeSecret(req) })) {
    return res.status(403).json({ error: 'Forbidden: cross-site request' });
  }
  if (req.isTunnel && !tunnelRouteAllowed(req.method, req.path)) {
    return res.status(403).json({ error: 'Action indisponible via le tunnel.' });
  }

  // Never serve the accounts/secret/chats store as a static file.
  if (req.path === '/server-data' || req.path.startsWith('/server-data/')) {
    return res.status(404).json({ error: 'Not found' });
  }

  // Security headers. connect-src 'self' is the important one: even if a script
  // were injected, it cannot exfiltrate the API keys to an external server.
  // The Glyphes app (/glyphes/) is framed by the IDE window itself, and shows
  // the Google profile picture of the linked account.
  const glyphesPage = req.path.startsWith('/glyphes/');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    glyphesPage ? "script-src 'self' https://maps.googleapis.com https://maps.gstatic.com" : "script-src 'self'",
    // Only the map of the Glyphes page still loads Google's own fonts.
    glyphesPage ? "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com" : "style-src 'self' 'unsafe-inline'",
    glyphesPage ? "font-src 'self' https://fonts.gstatic.com" : "font-src 'self'",
    glyphesPage ? "img-src 'self' data: blob: https://*.googleusercontent.com https://*.googleapis.com https://*.gstatic.com https://*.google.com https://*.ggpht.com" : "img-src 'self' data: blob:",
    glyphesPage ? "connect-src 'self' https://*.googleapis.com https://*.gstatic.com https://*.google.com" : "connect-src 'self'",
    glyphesPage ? "frame-src https://www.google.com" : "frame-src 'self'",
    glyphesPage ? "worker-src 'self' blob:" : "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    glyphesPage ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', glyphesPage ? 'SAMEORIGIN' : 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(self), camera=()');
  // Never cache the app shell, so updates always load (no stale script.js).
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Public routes take a few fields: no reason to buffer megabytes before the
// session check. The large limit is for chats carrying images.
app.use('/api/auth', express.json({ limit: '2mb' }));
app.use(express.json({ limit: '50mb' }));
// The web interface (index.html, css, js) lives in the interface/ folder.
app.use(express.static(path.join(APP_DIR, 'interface'), {
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  }
}));
