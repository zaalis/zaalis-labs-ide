// @ts-check
'use strict';

// Integrated browser, web search and page reading.

const crypto = require('crypto');
const { spawn } = require('child_process');
const platformRuntime = require('../../runtime/platform-runtime');
const { BrowserHost } = require('../../../zaalis-browser/host');
const { rankSearchResults } = require('../../services/search-ranking');

const { PORT, errorJournal } = require('./environment');
const { BROWSER_SECRET_FILE } = require('./app-bridges');

// ---------------------------------------------------------------------------
// AGENT TOOLS — read-only search & diagnostics (Grep / Glob / GitDiff / Doctor)
// ---------------------------------------------------------------------------
// These power the slash commands (/grep, /glob, /diff, /review, /doctor). They
// are strictly read-only, bounded in output, and path-guarded to the project.

// Navigateur intégré : zaalis Browser (vendu dans zaalis-browser/) s'exécute
// dans ce serveur et affiche ses vues WebView2 dans la fenêtre native de
// l'IDE (bouton globe). Aucune installation séparée n'est nécessaire. Un
// navigateur externe (celui par défaut du PC) n'est utilisé que sur demande
// explicite (?external=1, /search --externe, outil browser open_external).
const SEARCH_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36 zaalis/1.0';
const browserHost = new BrowserHost({
  dataDir: process.env.ZAALIS_BROWSER_DATA_DIR ||
    platformRuntime.browserDir(),
  secretFile: BROWSER_SECRET_FILE,
  idePort: PORT,
  log: (line) => console.error(line),
});
browserHost.connect();
// Jeton stable du processus pour l'outil Rust `browser` : il ne change pas
// entre deux tours, donc le démon n'est pas relancé à chaque requête.
const BROWSER_TOOL_TOKEN = crypto.randomBytes(32).toString('base64url');

function integratedBrowserUnavailable() {
  return {
    ok: false, status: 503,
    body: {
      error: 'browser_unavailable',
      message: 'Le navigateur intégré est disponible dans l\'application zaalis IDE (fenêtre native).',
    },
  };
}

function browserOffline() {
  const core = browserHost.core;
  return !!(core && core.settings && core.settings.offline);
}

async function openInIntegratedBrowser(targetUrl, { background = false } = {}) {
  const url = safeHttpUrl(targetUrl);
  if (!url) return { ok: false, status: 400, body: { error: 'invalid_url' } };
  if (!browserHost.available()) return integratedBrowserUnavailable();
  try {
    const opened = await browserHost.open(url, { background });
    return { ok: true, status: 200, body: { ok: true, target: 'integrated', ...opened } };
  } catch (error) {
    return { ok: false, status: 502, body: { error: error.message || 'navigateur intégré indisponible' } };
  }
}

// Navigateur externe = celui par défaut de Windows, seulement sur demande.
function openInExternalBrowser(targetUrl) {
  const url = safeHttpUrl(targetUrl);
  if (!url) return false;
  try {
    if (process.platform !== 'win32') return platformRuntime.openExternal(url);
    const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return true;
  } catch { return false; }
}

function decodeHtmlEntities(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(value || '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, ent) => {
    const key = ent.toLowerCase();
    if (key[0] === '#') {
      const n = key[1] === 'x' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return Object.prototype.hasOwnProperty.call(named, key) ? named[key] : m;
  });
}

function stripHtml(value) {
  return decodeHtmlEntities(String(value || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br)>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function safeHttpUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h === '::1') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true;
  const m = h.match(/^172\.(\d{1,2})\./);
  if (m) {
    const n = Number(m[1]);
    if (n >= 16 && n <= 31) return true;
  }
  return h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:');
}

function publicHttpUrl(raw) {
  const url = safeHttpUrl(raw);
  if (!url) return null;
  try {
    const u = new URL(url);
    if (isPrivateHost(u.hostname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

function searchPageUrl(query) {
  return `https://duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
}

function hostnameLabel(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

function faviconApiUrl(rawUrl) {
  const host = hostnameLabel(rawUrl);
  return host ? `/api/favicon?domain=${encodeURIComponent(host)}` : '';
}

function usefulQuote(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const firstSentence = clean.match(/^.{80,260}?[.!?](?:\s|$)/);
  const picked = firstSentence ? firstSentence[0] : clean.slice(0, 190);
  return picked.length < clean.length ? picked.replace(/[.,;:\s]+$/, '') + '...' : picked;
}

function resolveDuckUrl(href) {
  const cleaned = decodeHtmlEntities(href).trim();
  try {
    const u = new URL(cleaned, 'https://duckduckgo.com');
    const uddg = u.searchParams.get('uddg');
    return publicHttpUrl(uddg || u.toString());
  } catch {
    return null;
  }
}

function extractSearchResults(html, sourceQuery, limit) {
  const out = [];
  const seen = new Set();
  const re = /<a\b([^>]*\bclass=(["'])[^"']*(?:result__a|result-link)[^"']*\2[^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html || '')) !== null && out.length < limit) {
    const attrs = m[1] || '';
    const hrefMatch = attrs.match(/\bhref=(["'])([^"']+)\1/i);
    if (!hrefMatch) continue;
    const url = resolveDuckUrl(hrefMatch[2]);
    if (!url) continue;
    const key = url.replace(/#.*$/, '');
    if (seen.has(key)) continue;
    seen.add(key);

    const tail = String(html || '').slice(re.lastIndex, re.lastIndex + 1800);
    const sn = tail.match(/class=(["'])[^"']*(?:result__snippet|result-snippet)[^"']*\1[^>]*>([\s\S]*?)<\/(?:a|div|td)>/i);
    out.push({
      title: stripHtml(m[3]).slice(0, 180) || url,
      url,
      host: hostnameLabel(url),
      favicon: faviconApiUrl(url),
      snippet: sn ? stripHtml(sn[2]).slice(0, 500) : '',
      sourceQuery,
    });
  }
  return out;
}

async function fetchWithTimeout(url, timeoutMs, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const { headers = {}, ...rest } = options;
  try {
    return await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      ...rest,
      headers: {
        'User-Agent': SEARCH_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
        ...headers,
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function webSearch(query, limit) {
  const r = await fetchWithTimeout(searchPageUrl(query), 8000);
  if (!r.ok) return [];
  const html = await r.text();
  return extractSearchResults(html, query, limit);
}

// Background search for the agent's `browser` tool: nothing opens on screen.
// The answer carries the three links the conversation shows the user.
async function backgroundWebSearch(rawQuery) {
  const query = String(rawQuery || '').replace(/\s+/g, ' ').trim();
  const fail = (status, code, message, detail = '') => {
    errorJournal.record({ source: 'web-search', code, message, detail, context: { query: query.slice(0, 200) } });
    return { ok: false, status, error: message };
  };
  if (!query) return fail(400, 'empty_query', 'La recherche est vide : précisez ce qu’il faut chercher.');
  if (query.length > 500) return fail(400, 'query_too_long', 'La recherche est trop longue (500 caractères au maximum).');
  if (browserOffline()) return fail(503, 'offline', 'Le navigateur intégré est en mode hors ligne : désactivez ce mode pour lancer une recherche.');
  let results;
  try {
    results = await webSearch(query, 10);
  } catch (error) {
    const timeout = error && error.name === 'AbortError';
    return fail(504, timeout ? 'search_timeout' : 'search_unreachable',
      timeout ? 'Le moteur de recherche n’a pas répondu à temps. Vérifiez la connexion puis réessayez.'
        : 'Le moteur de recherche est injoignable. Vérifiez la connexion Internet puis réessayez.',
      error && (error.stack || error.message));
  }
  const links = rankSearchResults(query, results, 3).map(result => ({
    title: result.title || hostnameLabel(result.url), url: result.url,
    host: result.host || hostnameLabel(result.url), favicon: result.favicon || faviconApiUrl(result.url),
    snippet: String(result.snippet || '').slice(0, 280),
  }));
  if (!links.length) {
    return fail(502, 'no_results', `Aucun résultat exploitable pour « ${query.slice(0, 80)} ». Reformulez la recherche avec d’autres mots-clés.`,
      `${results.length} résultat(s) brut(s) avant filtrage`);
  }
  const listing = links.map((link, index) => `${index + 1}. ${link.title}\n   ${link.url}${link.snippet ? `\n   ${link.snippet}` : ''}`).join('\n');
  return {
    ok: true,
    body: {
      summary: `Recherche en arrière-plan : ${links.length} lien${links.length > 1 ? 's' : ''} retenu${links.length > 1 ? 's' : ''}`,
      query,
      links,
      result: `Recherche effectuée en arrière-plan pour « ${query} ». Les ${links.length} pages les plus pertinentes sont affichées à l’utilisateur sous forme de liens cliquables (ouverture dans le navigateur intégré) :\n${listing}\n\nPour lire une page, utilise web_fetch ou browser open sur son URL.`,
    },
  };
}

function pageTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? stripHtml(m[1]).slice(0, 180) : '';
}

function metaDescription(html) {
  const re = /<meta\b([^>]+)>/gi;
  let m;
  while ((m = re.exec(html || '')) !== null) {
    const attrs = m[1] || '';
    if (!/\bname=(["'])description\1/i.test(attrs) && !/\bproperty=(["'])og:description\1/i.test(attrs)) continue;
    const c = attrs.match(/\bcontent=(["'])([\s\S]*?)\1/i);
    if (c) return stripHtml(c[2]).slice(0, 400);
  }
  return '';
}

async function fetchPageExcerpt(url) {
  const safe = publicHttpUrl(url);
  if (!safe) return { error: 'URL non publique ignoree.' };
  try {
    const r = await fetchWithTimeout(safe, 9000);
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    const len = Number(r.headers.get('content-length') || 0);
    if (!r.ok) return { error: `HTTP ${r.status}` };
    if (len && len > 3 * 1024 * 1024) return { error: 'Page trop lourde pour le resume.' };
    if (ct && !/text\/html|text\/plain|application\/xhtml|application\/xml/.test(ct)) {
      return { error: `Type non texte (${ct.split(';')[0]}).` };
    }
    const html = await r.text();
    return {
      title: pageTitle(html),
      description: metaDescription(html),
      excerpt: stripHtml(html).slice(0, 3200),
    };
  } catch (e) {
    return { error: e && e.name === 'AbortError' ? 'Timeout' : ((e && e.message) || 'Erreur lecture page') };
  }
}

function deepSearchQueries(query) {
  const base = String(query || '').replace(/\s+/g, ' ').trim();
  const out = [base, `${base} official source`, `${base} documentation`, `${base} analysis`];
  return Array.from(new Set(out)).filter(Boolean).slice(0, 4);
}

module.exports = {
  BROWSER_TOOL_TOKEN, backgroundWebSearch, browserHost, browserOffline, deepSearchQueries, faviconApiUrl, fetchPageExcerpt,
  fetchWithTimeout, hostnameLabel, integratedBrowserUnavailable, isPrivateHost, openInExternalBrowser, openInIntegratedBrowser,
  safeHttpUrl, usefulQuote, webSearch,
};
