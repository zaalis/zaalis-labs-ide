'use strict';

// OAuth 2.1 sign-in for remote MCP servers (Notion, Linear, Sentry, Atlassian…),
// as the MCP authorization specification describes it:
//
//   1. the server answers 401 with WWW-Authenticate: resource_metadata="…"
//      (RFC 9728), or publishes /.well-known/oauth-protected-resource;
//   2. that document names the authorization server, whose metadata comes from
//      /.well-known/oauth-authorization-server (RFC 8414) or OpenID discovery;
//   3. Zaalis registers itself as a public client (RFC 7591, no secret) unless
//      the user gave a client id, then opens the authorization page in the
//      browser with PKCE (S256) and the `resource` indicator (RFC 8707);
//   4. the browser comes back to /api/mcp-oauth/callback on this PC; the code
//      is exchanged for tokens, kept encrypted with the user's servers, and
//      refreshed before they expire.

const crypto = require('node:crypto');

const PENDING_TTL_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const b64url = (buffer) => Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function oauthError(message, status = 400) { return Object.assign(new Error(message), { status }); }

// Only HTTPS, or HTTP on this machine (a local server, the tests).
function safeUrl(value) {
  let url;
  try { url = new URL(String(value || '')); } catch { return null; }
  if (url.username || url.password) return null;
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return url;
  return null;
}

async function getJson(url) {
  const safe = safeUrl(url);
  if (!safe) return null;
  try {
    const response = await fetch(safe, { headers: { Accept: 'application/json', 'MCP-Protocol-Version': '2025-06-18' }, redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) return null;
    const data = await response.json();
    return data && typeof data === 'object' ? data : null;
  } catch { return null; }
}

function headerParam(header, name) {
  const match = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^,\\s]+))`, 'i').exec(String(header || ''));
  return match ? (match[1] ?? match[2]) : '';
}

// Well-known locations, path-aware first (RFC 8414 §3.1, RFC 9728 §3.1).
function wellKnown(base, suffix) {
  const url = new URL(base);
  const pathPart = url.pathname.replace(/\/+$/, '');
  const out = [];
  if (pathPart && pathPart !== '/') out.push(`${url.origin}/.well-known/${suffix}${pathPart}`);
  out.push(`${url.origin}/.well-known/${suffix}`);
  return out;
}

// Where and how to sign in for this MCP endpoint.
async function discover(endpoint, wwwAuthenticate = '') {
  const target = safeUrl(endpoint);
  if (!target) throw oauthError('Adresse MCP invalide pour OAuth.');
  let resource = null;
  const advertised = headerParam(wwwAuthenticate, 'resource_metadata');
  if (advertised) resource = await getJson(advertised);
  if (!resource) for (const candidate of wellKnown(target.toString(), 'oauth-protected-resource')) { resource = await getJson(candidate); if (resource) break; }
  const issuer = (resource && Array.isArray(resource.authorization_servers) && resource.authorization_servers[0]) || target.origin;
  let metadata = null;
  for (const candidate of [...wellKnown(issuer, 'oauth-authorization-server'), ...wellKnown(issuer, 'openid-configuration')]) {
    metadata = await getJson(candidate);
    if (metadata && metadata.authorization_endpoint && metadata.token_endpoint) break;
    metadata = null;
  }
  if (!metadata) throw oauthError('Ce serveur MCP ne publie pas de connexion OAuth : utilisez un jeton d’accès (Bearer) à la place.', 404);
  if (!safeUrl(metadata.authorization_endpoint) || !safeUrl(metadata.token_endpoint)) throw oauthError('Points d’accès OAuth non sécurisés refusés.');
  const scope = headerParam(wwwAuthenticate, 'scope') || (resource && Array.isArray(resource.scopes_supported) ? resource.scopes_supported.join(' ') : '');
  return {
    resource: (resource && typeof resource.resource === 'string' && resource.resource) || target.toString(),
    issuer: metadata.issuer || issuer,
    authorizationEndpoint: metadata.authorization_endpoint,
    tokenEndpoint: metadata.token_endpoint,
    registrationEndpoint: safeUrl(metadata.registration_endpoint) ? metadata.registration_endpoint : '',
    scope,
    pkce: !Array.isArray(metadata.code_challenge_methods_supported) || metadata.code_challenge_methods_supported.includes('S256'),
  };
}

async function postForm(url, fields, { clientId, clientSecret } = {}) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) if (value !== undefined && value !== '') body.set(key, value);
  if (clientSecret) headers.Authorization = 'Basic ' + Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64');
  else if (clientId) body.set('client_id', clientId);
  const response = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  const text = await response.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = Object.fromEntries(new URLSearchParams(text)); }
  if (!response.ok || data.error) throw oauthError(`Connexion refusée par le serveur : ${data.error_description || data.error || `HTTP ${response.status}`}`, 502);
  if (!data.access_token) throw oauthError('Le serveur n’a renvoyé aucun jeton d’accès.', 502);
  return data;
}

function tokenRecord(data, previous = {}) {
  const expiresIn = Number(data.expires_in);
  return {
    accessToken: String(data.access_token),
    refreshToken: String(data.refresh_token || previous.refreshToken || ''),
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0,
    scope: String(data.scope || previous.scope || ''),
  };
}

class McpOAuth {
  // persist(userId, serverId, record|null): where the encrypted record goes.
  // read(userId, serverId): the record kept for that server, or null.
  constructor({ persist = undefined, read = undefined, clientName = 'Zaalis Labs IDE' } = {}) {
    this.persist = persist; this.read = read; this.clientName = clientName;
    this.pending = new Map();
    this.done = new Map();
    this.refreshing = new Map();
  }

  // Build the authorization URL for one server. `server` is the stored entry
  // with id and endpoint; `oauthClientId`/`oauthClientSecret` are optional.
  async start(userId, server, { redirectUri, wwwAuthenticate } = {}) {
    if (!server || !server.endpoint) throw oauthError('Seuls les serveurs MCP distants (HTTP) utilisent OAuth.');
    let hint = wwwAuthenticate || '';
    if (!hint) {
      // Ask the server itself where to sign in: its 401 carries the address.
      try {
        const probe = await fetch(safeUrl(server.endpoint), { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: this.clientName, version: '1.0' } } }),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        hint = probe.headers.get('www-authenticate') || '';
        await probe.text().catch(() => '');
      } catch { /* unavailable: the previous state is kept */ }
    }
    const found = await discover(server.endpoint, hint);
    let clientId = String(server.oauthClientId || '');
    let clientSecret = String(server.oauthClientSecret || '');
    if (!clientId) {
      if (!found.registrationEndpoint) throw oauthError('Ce serveur n’accepte pas l’enregistrement automatique : renseignez un « Client ID » OAuth dans les options avancées.', 400);
      const response = await fetch(found.registrationEndpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        body: JSON.stringify({ client_name: this.clientName, redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...(found.scope ? { scope: found.scope } : {}) }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.client_id) throw oauthError(`Enregistrement OAuth refusé : ${data.error_description || data.error || `HTTP ${response.status}`}`, 502);
      clientId = String(data.client_id);
      clientSecret = String(data.client_secret || '');
    }
    const verifier = b64url(crypto.randomBytes(48));
    const state = b64url(crypto.randomBytes(24));
    const url = new URL(found.authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('state', state);
    if (found.pkce) { url.searchParams.set('code_challenge', b64url(crypto.createHash('sha256').update(verifier).digest())); url.searchParams.set('code_challenge_method', 'S256'); }
    if (found.scope) url.searchParams.set('scope', found.scope);
    url.searchParams.set('resource', found.resource);
    this.sweep();
    this.pending.set(state, { userId, serverId: server.id, endpoint: server.endpoint, verifier, redirectUri, clientId, clientSecret, tokenEndpoint: found.tokenEndpoint, resource: found.resource, at: Date.now() });
    return { url: url.toString(), state };
  }

  sweep() {
    const now = Date.now();
    for (const [state, entry] of this.pending) if (now - entry.at > PENDING_TTL_MS) this.pending.delete(state);
    for (const [state, entry] of this.done) if (now - entry.at > PENDING_TTL_MS) this.done.delete(state);
  }

  // The browser came back with ?code&state.
  async finish(state, code, error) {
    const entry = this.pending.get(String(state || ''));
    if (!entry) throw oauthError('Demande de connexion inconnue ou expirée : relancez « Se connecter ».', 400);
    this.pending.delete(state);
    try {
      if (error) throw oauthError(`Connexion annulée : ${error}`);
      if (!code) throw oauthError('Aucun code d’autorisation reçu.');
      const data = await postForm(entry.tokenEndpoint, { grant_type: 'authorization_code', code, redirect_uri: entry.redirectUri, code_verifier: entry.verifier, resource: entry.resource }, entry);
      const record = { ...tokenRecord(data), endpoint: entry.endpoint, tokenEndpoint: entry.tokenEndpoint, clientId: entry.clientId, clientSecret: entry.clientSecret, resource: entry.resource, connectedAt: Date.now() };
      await this.persist(entry.userId, entry.serverId, record);
      this.done.set(state, { ok: true, serverId: entry.serverId, userId: entry.userId, at: Date.now() });
      return { serverId: entry.serverId, userId: entry.userId };
    } catch (failure) {
      this.done.set(state, { ok: false, error: failure.message, serverId: entry.serverId, userId: entry.userId, at: Date.now() });
      throw failure;
    }
  }

  status(userId, state) {
    if (this.pending.has(state) && this.pending.get(state).userId === userId) return { state: 'pending' };
    const done = this.done.get(state);
    if (!done || done.userId !== userId) return { state: 'unknown' };
    return done.ok ? { state: 'connected', serverId: done.serverId } : { state: 'error', error: done.error };
  }

  // A valid access token for this server, refreshed if it expires within a
  // minute. '' when the user never connected (or the endpoint changed since).
  async accessToken(userId, server) {
    const record = await this.read(userId, server.id);
    if (!record || !record.accessToken || record.endpoint !== server.endpoint) return '';
    if (!record.expiresAt || record.expiresAt - Date.now() > 60_000) return record.accessToken;
    if (!record.refreshToken) return record.expiresAt > Date.now() ? record.accessToken : '';
    const key = `${userId}\n${server.id}`;
    if (!this.refreshing.has(key)) {
      this.refreshing.set(key, (async () => {
        try {
          const data = await postForm(record.tokenEndpoint, { grant_type: 'refresh_token', refresh_token: record.refreshToken, resource: record.resource }, record);
          const next = { ...record, ...tokenRecord(data, record) };
          await this.persist(userId, server.id, next);
          return next.accessToken;
        } catch { return record.expiresAt > Date.now() ? record.accessToken : ''; }
        finally { this.refreshing.delete(key); }
      })());
    }
    return this.refreshing.get(key);
  }
}

module.exports = { McpOAuth, discover, headerParam, safeUrl };
