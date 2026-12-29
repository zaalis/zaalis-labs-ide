// @ts-check
'use strict';

// Ollama and Hugging Face catalogues.

const os = require('os');
const compatProviders = require('../../accounts/compat-providers');
const { createLiveCatalog, recommendQuant } = require('../../services/live-model-catalog');

const { app } = require('./environment');
const { sharedConfigForUser } = require('./shared-config');
const { compatKey } = require('./providers');

// GET /api/ollama-models?url=...  -> { models: [names] }
app.get('/api/ollama-models', async (req, res) => {
  try {
    const configured = sharedConfigForUser(req.user).ollamaUrl || 'http://127.0.0.1:11434';
    const url = (req.isMobile ? configured : String(req.query.url || configured)).replace(/\/+$/, '');
    const r = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error('Ollama a répondu HTTP ' + r.status);
    const data = await r.json();
    const list = (data.models || []).filter((m) => m.name);
    res.json({ models: list.map((m) => m.name), sizes: Object.fromEntries(list.map((m) => [m.name, m.size || 0])) });
  } catch (err) {
    // Ollama not running is a normal state, asked for every 30 seconds: no error status.
    if (err && (err.cause || err.name === 'TimeoutError')) return res.json({ models: [], sizes: {}, offline: true, error: 'Ollama ne répond pas.' });
    res.status(500).json({ error: err.message });
  }
});

// GET /api/ollama-pull?name=...&url=...  -> Ollama's own progress (NDJSON).
// Leaving cancels: Ollama keeps what it has and resumes the next time.
app.get('/api/ollama-pull', async (req, res) => {
  const name = String(req.query.name || '').trim();
  const configured = sharedConfigForUser(req.user).ollamaUrl || 'http://127.0.0.1:11434';
  const url = (req.isMobile ? configured : String(req.query.url || configured)).replace(/\/+$/, '');
  if (!name) return res.status(400).json({ error: 'Nom de modèle requis.' });
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-store');
  const gone = new AbortController();
  res.on('close', () => gone.abort());
  try {
    const r = await fetch(`${url}/api/pull`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, stream: true }), signal: gone.signal });
    if (!r.ok) {
      const detail = await r.json().catch(() => ({}));
      throw new Error(detail.error || `Ollama a répondu HTTP ${r.status}`);
    }
    for await (const chunk of /** @type {any} */ (r.body)) if (!res.write(chunk)) await new Promise((resolve) => { res.once('drain', () => resolve(undefined)); res.once('close', () => resolve(undefined)); });
  } catch (err) {
    if (!gone.signal.aborted) res.write(JSON.stringify({ error: err.cause ? 'Ollama ne répond pas : lancez-le, puis réessayez.' : err.message }) + '\n');
  }
  res.end();
});

// POST /api/ollama-delete  { name, url }  -> uninstall a model from Ollama
app.post('/api/ollama-delete', async (req, res) => {
  try {
    const name = req.body && req.body.name;
    const url = ((req.body && req.body.url) || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    if (!name) return res.status(400).json({ error: 'name required' });
    const r = await fetch(`${url}/api/delete`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      return res.status(500).json({ error: t || ('HTTP ' + r.status) });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/hf-search?q=...  -> search GGUF models on Hugging Face (proxied)
app.get('/api/hf-search', async (req, res) => {
  try {
    const q = (req.query.q || '').toString().trim();
    const sort = ['downloads', 'likes', 'trendingScore', 'lastModified'].includes(String(req.query.sort)) ? req.query.sort : 'downloads';
    const limit = Math.min(parseInt(String(req.query.limit), 10) || 40, 50);
    const searchParam = q ? `search=${encodeURIComponent(q)}&` : '';
    const u = `https://huggingface.co/api/models?${searchParam}filter=gguf&sort=${sort}&direction=-1&limit=${limit}&full=true`;
    const r = await fetch(u, { headers: { 'User-Agent': 'zaalis-ide' }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('huggingface.co a répondu HTTP ' + r.status);
    const data = await r.json();
    const NOISE = new Set(['gguf', 'text-generation', 'transformers', 'region:us', 'endpoints_compatible', 'autotrain_compatible', 'conversational']);
    const models = (Array.isArray(data) ? data : []).map((m) => ({
      id: m.id || m.modelId,
      downloads: m.downloads || 0,
      likes: m.likes || 0,
      pipeline: m.pipeline_tag || '',
      // a few meaningful tags (languages, base model, size...) without the noise
      tags: (m.tags || []).filter((t) => !NOISE.has(t) && !t.includes(':') && t.length < 22).slice(0, 5),
    })).filter((m) => m.id);
    res.json({ models });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/hf-files?id=<repo>  -> available GGUF quantizations with sizes.
// Split models are one entry (all parts summed); vision projectors are left out.
app.get('/api/hf-files', async (req, res) => {
  try {
    const quants = await liveCatalog.ggufFiles(String(req.query.id || ''), { force: req.query.refresh === '1', token: compatKey(req.user, compatProviders.get('huggingface')) });
    const best = recommendQuant(quants);
    res.json({ quants: quants.map((q) => ({ ...q, recommended: q === best })) });
  } catch (err) {
    res.status(err.status === 400 ? 400 : 502).json({ error: err.message });
  }
});

// Installable models read live from Hugging Face and ollama.com.
const liveCatalog = createLiveCatalog();
function catalogRoute(read) {
  return async (req, res) => {
    try {
      res.json(await read(req.query, { force: req.query.refresh === '1' }));
    } catch (err) {
      res.status(err.status === 400 ? 400 : 502).json({ error: err.message });
    }
  };
}
app.get('/api/catalog/gguf', catalogRoute(async (query, options) => ({ ...await liveCatalog.gguf(options), memory: os.totalmem() })));
app.get('/api/catalog/ollama', catalogRoute(async (query, options) => ({ ...await liveCatalog.ollama(options), memory: os.totalmem() })));
app.get('/api/catalog/ollama-tags', catalogRoute(async (query, options) => ({ tags: await liveCatalog.ollamaTags(String(query.name || ''), options) })));

module.exports = {
  liveCatalog,
};
