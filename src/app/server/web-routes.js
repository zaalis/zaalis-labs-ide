// @ts-check
'use strict';

// Browser, deep search and error log routes.

const { app, errorJournal } = require('./environment');
const {
  browserHost, browserOffline, deepSearchQueries, faviconApiUrl, fetchPageExcerpt, fetchWithTimeout, hostnameLabel,
  integratedBrowserUnavailable, isPrivateHost, openInExternalBrowser, openInIntegratedBrowser, safeHttpUrl, usefulQuote,
  webSearch,
} = require('./web-tools');

app.get('/api/favicon', async (req, res) => {
  const domain = String(req.query.domain || '').trim().toLowerCase();
  if (!/^[a-z0-9.-]{1,253}$/i.test(domain) || isPrivateHost(domain)) {
    return res.status(400).json({ error: 'invalid domain' });
  }
  try {
    const url = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`;
    const r = await fetchWithTimeout(url, 6000, { headers: { Accept: 'image/png,image/*;q=0.8,*/*;q=0.5' } });
    if (!r.ok) return res.status(r.status).end();
    const bytes = Buffer.from(await r.arrayBuffer());
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.end(bytes);
  } catch (e) {
    res.status(502).json({ error: 'favicon unavailable', detail: e && e.message });
  }
});

app.get('/api/browser-search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'q is required' });
  const mode = String(req.query.mode || 'newtab').toLowerCase();
  if (/^(1|true|yes)$/i.test(String(req.query.external || ''))) {
    const url = `https://www.google.com/search?q=${encodeURIComponent(q)}`;
    if (!openInExternalBrowser(url)) return res.status(502).json({ error: 'external_unavailable' });
    return res.json({ ok: true, query: q, target: 'external', url });
  }
  if (!browserHost.available()) {
    const unavailable = integratedBrowserUnavailable();
    return res.status(unavailable.status).json(unavailable.body);
  }
  try {
    const opened = await browserHost.search(q, { newTab: mode !== 'active' });
    res.json({ ok: true, query: q, mode, target: 'integrated', url: opened.url });
  } catch (error) {
    res.status(502).json({ error: error.message || 'navigateur intégré indisponible' });
  }
});

app.get('/api/browser-open', async (req, res) => {
  const url = safeHttpUrl(req.query.url);
  if (!url) return res.status(400).json({ error: 'url is required' });
  if (/^(1|true|yes)$/i.test(String(req.query.external || ''))) {
    if (!openInExternalBrowser(url)) return res.status(502).json({ error: 'external_unavailable' });
    return res.json({ ok: true, url, target: 'external' });
  }
  const background = /^(1|true|yes)$/i.test(String(req.query.background || ''));
  const r = await openInIntegratedBrowser(url, { background });
  if (!r.ok) return res.status(r.status).json(r.body);
  res.json({ ok: true, url, target: 'integrated', browser: r.body });
});

// IDE error journal: the interface reports the failures it shows the user
// (links that could not open, copy refused…) and can list the latest ones.
app.get('/api/error-log', (req, res) => {
  const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
  res.json({ file: errorJournal.file, entries: errorJournal.recent(limit) });
});
app.post('/api/error-log', (req, res) => {
  const body = req.body || {};
  const message = String(body.message || '').trim();
  if (!message) return res.status(400).json({ error: 'Message d’erreur requis.' });
  const entry = errorJournal.record({ source: 'interface:' + String(body.source || 'ui').slice(0, 40), code: String(body.code || 'ui_error'),
    message, detail: body.detail, context: body.context && typeof body.context === 'object' ? body.context : null, userId: req.user && req.user.id });
  res.json({ ok: true, id: entry.id });
});

app.get('/api/browser/status', (req, res) => {
  res.json({ available: browserHost.available(), started: !!browserHost.core, tabs: browserHost.tabs() });
});
app.post('/api/browser/language', (req, res) => {
  if (req.isMobile || req.isTunnel || req.isBrowser) return res.sendStatus(403);
  browserHost.setLanguage(req.body.language);
  res.json({ language: browserHost.language });
});

app.post('/api/deep-search', async (req, res) => {
  const query = String(req.body && req.body.query || '').trim();
  if (!query) return res.status(400).json({ error: 'query is required' });

  const maxResults = Math.max(3, Math.min(12, Number(req.body.maxResults || 8)));
  const maxPages = Math.max(1, Math.min(8, Number(req.body.maxPages || 5)));
  const openTabs = Math.max(0, Math.min(8, Number(req.body.openTabs || 5)));

  // The search opens first in the integrated browser, so the user sees it
  // happen. If its secure local mode is on, no web request is made at all.
  if (browserOffline()) {
    return res.status(409).json({ error: 'offline_mode', message: 'Mode local sécurisé actif : recherche impossible.' });
  }
  let searchTab = null;
  if (browserHost.available()) {
    try { searchTab = await browserHost.search(query, { newTab: true }); } catch { /* unavailable: the previous state is kept */ }
  }

  const searchedQueries = deepSearchQueries(query);
  const all = [];
  const seen = new Set();
  for (const q of searchedQueries) {
    try {
      const results = await webSearch(q, Math.ceil(maxResults / 2) + 2);
      for (const r of results) {
        const key = r.url.replace(/#.*$/, '');
        if (seen.has(key)) continue;
        seen.add(key);
        all.push(r);
        if (all.length >= maxResults) break;
      }
    } catch { /* unavailable: the previous state is kept */ }
    if (all.length >= maxResults) break;
  }

  for (const result of /** @type {any[]} */ (all).slice(0, maxPages)) {
    Object.assign(result, await fetchPageExcerpt(result.url));
    result.host = result.host || hostnameLabel(result.url);
    result.favicon = result.favicon || faviconApiUrl(result.url);
    result.quote = usefulQuote(result.excerpt || result.description || result.snippet);
  }

  const opened = searchTab ? [{ url: searchTab.url, kind: 'search', foreground: true, target: 'integrated' }] : [];
  if (searchTab) {
    for (const result of all.slice(0, openTabs)) {
      const openedTab = await openInIntegratedBrowser(result.url, { background: true });
      if (openedTab.ok) opened.push({ url: result.url, kind: 'source', foreground: false, target: 'integrated' });
    }
  }

  res.json({ ok: true, query, searchedQueries, results: all, opened });
});
