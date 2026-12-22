// Catalogue des modèles installables, lu en direct chez Hugging Face et Ollama.
//
// Rien n'est écrit en dur : les modèles, leurs tailles et leurs variantes viennent
// des deux sites au moment de l'ouverture (avec un petit cache pour éviter de les
// rappeler à chaque frappe). En cas de coupure, la dernière réponse connue est
// servie et marquée « stale ».

const HF = 'https://huggingface.co';
const OLLAMA = 'https://ollama.com';
const UA = { 'User-Agent': 'zaalis-ide' };
const TTL_MS = 10 * 60 * 1000;
const MIN_REFRESH_MS = 15 * 1000;

// Éditeurs de GGUF reconnus : le classement « tendance » brut de Hugging Face est
// rempli de dérivés anonymes, qui restent accessibles dans l'onglet de recherche.
const PUBLISHERS = ['unsloth', 'bartowski', 'lmstudio-community', 'ggml-org', 'Qwen', 'google', 'nvidia', 'openbmb', 'mistralai', 'ibm-granite', 'LiquidAI', 'HuggingFaceTB'];
const CHAT_PIPELINES = new Set(['', 'text-generation', 'image-text-to-text', 'any-to-any', 'text2text-generation']);
const NOT_CHAT = /embed|rerank|transcribe|whisper|\btts\b|-asr|translat|ocr|guard|reward/i;
const QUANT_PREFERENCE = ['Q4_K_M', 'Q4_K_S', 'Q4_0', 'QAT_Q4_0', 'IQ4_XS', 'Q5_K_M', 'Q5_K_S', 'Q3_K_M', 'Q6_K', 'Q8_0'];
const SPLIT_RE = /-(\d{5})-of-(\d{5})\.gguf$/i;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const OLLAMA_NAME_RE = /^(?:[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/;

/** Every file of a split GGUF, given its first part. A plain file is returned alone. */
function splitParts(file) {
  const match = String(file || '').match(SPLIT_RE);
  if (!match) return [file];
  const count = Number(match[2]);
  if (!count || count > 99) return [file];
  return Array.from({ length: count }, (_, i) => file.replace(SPLIT_RE, `-${String(i + 1).padStart(5, '0')}-of-${match[2]}.gguf`));
}

/** True for part 2, 3… of a split model: those are not models of their own. */
function isContinuationPart(file) {
  const match = String(file || '').match(SPLIT_RE);
  return Boolean(match) && Number(match[1]) > 1;
}

function quantName(file) {
  const base = file.split('/').pop().replace(SPLIT_RE, '.gguf').replace(/\.gguf$/i, '');
  const match = base.match(/(?:^|[-_.])((?:QAT[-_])?(?:IQ\d[A-Z0-9_]*|Q\d(?:_[A-Z0-9]+)*|TQ\d[A-Z0-9_]*|BF16|FP16|F16|F32))(?=$|[-.])/i);
  return match ? match[1].toUpperCase().replace('-', '_') : 'DEFAULT';
}

/** Groups a repository's files by quantization, ignoring vision projectors and helper files. */
function quantGroups(siblings) {
  const sets = new Map();
  for (const sibling of siblings || []) {
    const file = sibling.rfilename || sibling.path || '';
    if (!/\.gguf$/i.test(file)) continue;
    if (/(^|\/|[-_.])(mmproj|mtp|imatrix|draft|dspark|vocab)([-_./]|$)/i.test(file)) continue;
    const key = file.replace(SPLIT_RE, '.gguf');
    const set = sets.get(key) || { quant: quantName(file), files: [] };
    set.files.push({ file, size: sibling.size || 0 });
    sets.set(key, set);
  }
  const groups = new Map();
  for (const set of sets.values()) {
    set.files.sort((a, b) => a.file.localeCompare(b.file));
    const first = set.files[0].file;
    // An unfinished upload would download as a model that cannot load.
    if (splitParts(first).length !== set.files.length) continue;
    const candidate = { quant: set.quant, size: set.files.reduce((sum, f) => sum + f.size, 0), file: first, files: set.files };
    const current = groups.get(candidate.quant);
    if (!current || first.length < current.file.length) groups.set(candidate.quant, candidate);
  }
  let quants = [...groups.values()].filter((q) => q.size > 0);
  if (quants.some((q) => q.quant !== 'DEFAULT')) quants = quants.filter((q) => q.quant !== 'DEFAULT');
  return quants.sort((a, b) => a.size - b.size);
}

function recommendQuant(quants) {
  for (const name of QUANT_PREFERENCE) {
    const hit = quants.find((q) => q.quant === name);
    if (hit) return hit;
  }
  return quants[Math.floor(quants.length / 2)] || null;
}

const decode = (text) => String(text || '')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ')
  .trim();

/** ollama.com has no public catalogue API: the library page is read as a whole. */
function parseOllamaLibrary(html) {
  const models = [];
  const seen = new Set();
  for (const block of String(html || '').split(/<li[\s>]/).slice(1)) {
    const link = block.match(/href="\/library\/([^"?#:]+)"/);
    if (!link || seen.has(link[1])) continue;
    const name = link[1];
    const description = decode((block.match(/<p class="max-w-lg[^"]*">([\s\S]*?)<\/p>/) || [])[1]);
    const chips = [...block.matchAll(/<span[^>]*class="inline-flex[^"]*text-(indigo|cyan|blue)-\d+[^"]*"[^>]*>([\s\S]*?)<\/span>/g)]
      .map((m) => ({ kind: m[1], text: decode(m[2]).toLowerCase() }))
      .filter((c) => c.text);
    const capabilities = chips.filter((c) => c.kind !== 'blue').map((c) => c.text);
    const sizes = chips.filter((c) => c.kind === 'blue').map((c) => c.text);
    // Cloud-only and embedding entries cannot be installed and chatted with.
    if (capabilities.includes('embedding') || (capabilities.includes('cloud') && !sizes.length)) continue;
    const pulls = (block.match(/<span[^>]*>\s*([\d.,]+[KMB]?)\s*<\/span>\s*<span[^>]*>(?:&nbsp;|\s)*Pulls/i) || [])[1] || '';
    const updated = decode((block.match(/Updated(?:&nbsp;|\s)*<\/span>\s*<span[^>]*>([\s\S]*?)<\/span>/) || [])[1]);
    seen.add(name);
    models.push({ name, description, capabilities: capabilities.filter((c) => c !== 'cloud'), sizes, pulls, updated });
  }
  return models;
}

function parseOllamaTags(html, name) {
  const tags = [];
  const seen = new Set();
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`href="/(?:library/)?${escaped}:([A-Za-z0-9._-]+)"[^>]*class="md:hidden[\\s\\S]*?</a>`, 'g');
  for (const match of String(html || '').matchAll(re)) {
    const tag = match[1];
    if (seen.has(tag)) continue;
    seen.add(tag);
    const text = decode(match[0]);
    const size = text.match(/(\d+(?:\.\d+)?)\s*([KMGT]B)/);
    if (!size) continue; // cloud tags have nothing to download
    const context = text.match(/(\d+[KM]?)\s*context/i);
    tags.push({
      tag,
      size: Number(size[1]) * ({ KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 })[size[2]],
      context: context ? context[1] : '',
    });
  }
  return tags;
}

function createLiveCatalog({ fetchImpl = (...args) => fetch(...args), now = Date.now } = {}) {
  const cache = new Map();

  async function request(url, as = 'json', token = '') {
    const res = await fetchImpl(url, { headers: token ? { ...UA, Authorization: `Bearer ${token}` } : UA, signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      const error = new Error(`${new URL(url).host} a répondu HTTP ${res.status}`);
      error.status = res.status;
      throw error;
    }
    return res[as]();
  }

  async function cached(key, load, force, ttl = TTL_MS) {
    const entry = cache.get(key) || {};
    const age = now() - (entry.at || 0);
    if (entry.value !== undefined && age < (force ? MIN_REFRESH_MS : ttl)) return { value: entry.value, fetchedAt: entry.at, stale: false };
    if (!entry.pending) {
      entry.pending = load().then((value) => {
        entry.value = value;
        entry.at = now();
        return value;
      }).finally(() => { entry.pending = null; });
      cache.set(key, entry);
    }
    try {
      await entry.pending;
      return { value: entry.value, fetchedAt: entry.at, stale: false };
    } catch (error) {
      if (entry.value !== undefined) return { value: entry.value, fetchedAt: entry.at, stale: true, error: error.message };
      throw error;
    }
  }

  // The files of a repository. With a key (private or reserved repository) the
  // answer is that account's own: it never enters the shared cache.
  async function siblings(repo, { force = false, token = '' } = {}) {
    if (!REPO_RE.test(String(repo || ''))) throw Object.assign(new Error('Dépôt Hugging Face invalide.'), { status: 400 });
    const load = async (key) => (await request(`${HF}/api/models/${repo}?blobs=true`, 'json', key)).siblings || [];
    try { return (await cached(`files:${repo}`, () => load(''), force)).value; }
    catch (error) { if (token && [401, 403, 404].includes(error.status)) return load(token); throw error; }
  }
  async function ggufFiles(repo, options) { return quantGroups(await siblings(repo, options)); }
  // file -> { size, sha256 }, as announced by the site.
  async function fileFacts(repo, options) {
    return new Map((await siblings(repo, options)).map((item) => [item.rfilename, { size: item.lfs?.size || item.size || 0, sha256: /^[0-9a-f]{64}$/i.test(item.lfs?.sha256 || '') ? item.lfs.sha256 : '' }]));
  }

  async function loadGguf() {
    const expand = ['gguf', 'downloads', 'likes', 'lastModified', 'trendingScore', 'pipeline_tag', 'gated']
      .map((field) => `expand[]=${field}`).join('&');
    const lists = await Promise.allSettled(PUBLISHERS.map((author) =>
      request(`${HF}/api/models?author=${encodeURIComponent(author)}&filter=gguf&sort=trendingScore&direction=-1&limit=12&${expand}`)));
    if (lists.every((l) => l.status === 'rejected')) throw lists[0].reason;

    const byModel = new Map();
    for (const entry of lists.flatMap((l) => (l.status === 'fulfilled' && Array.isArray(l.value) ? l.value : []))) {
      const [author, repo = ''] = String(entry.id || '').split('/');
      const params = entry.gguf?.total || 0;
      // Gated repositories need a Hugging Face account; over 130B no PC here can run them.
      if (!repo || entry.gated || !CHAT_PIPELINES.has(entry.pipeline_tag || '') || NOT_CHAT.test(repo)) continue;
      if (!entry.gguf?.context_length || params > 130e9) continue;
      const label = repo.replace(/-gguf$/i, '').replace(new RegExp(`^(Qwen|google|mistralai|nvidia|meta-llama|openai|deepseek-ai|microsoft)_`, 'i'), '');
      const key = label.toLowerCase();
      const model = {
        repo: entry.id, author, label, params,
        context: entry.gguf.context_length || 0,
        downloads: entry.downloads || 0,
        likes: entry.likes || 0,
        trending: entry.trendingScore || 0,
        updated: entry.lastModified || '',
      };
      const current = byModel.get(key);
      if (!current || model.trending > current.trending || (model.trending === current.trending && model.downloads > current.downloads)) byModel.set(key, model);
    }

    const ranked = [...byModel.values()].sort((a, b) => b.trending - a.trending || b.downloads - a.downloads);
    const small = ranked.filter((m) => m.params <= 10e9).slice(0, 8);
    const picked = [...new Set([...ranked.filter((m) => m.params > 10e9).slice(0, 16), ...small, ...ranked])].slice(0, 24)
      .sort((a, b) => b.trending - a.trending || b.downloads - a.downloads);

    // Real download size of the recommended quantization, a few repositories at a time.
    let next = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (next < picked.length) {
        const model = picked[next++];
        try {
          const best = recommendQuant(await ggufFiles(model.repo));
          if (best) { model.quant = best.quant; model.size = best.size; }
          else model.empty = true;
        } catch { /* the model stays listed without a suggested size */ }
      }
    }));
    return picked.filter((m) => !m.empty);
  }

  async function gguf({ force = false } = {}) {
    const { value, ...meta } = await cached('gguf', loadGguf, force);
    return { models: value, ...meta };
  }

  async function ollama({ force = false } = {}) {
    const { value, ...meta } = await cached('ollama', async () => {
      const [popular, newest] = await Promise.all(['popular', 'newest'].map(async (sort) =>
        parseOllamaLibrary(await request(`${OLLAMA}/library?sort=${sort}`, 'text'))));
      if (!popular.length && !newest.length) throw new Error('La page de ollama.com n’a pas pu être lue.');
      return { popular: popular.slice(0, 24), newest: newest.slice(0, 12) };
    }, force);
    return { ...value, ...meta };
  }

  async function ollamaTags(name, { force = false } = {}) {
    if (!OLLAMA_NAME_RE.test(String(name || ''))) throw Object.assign(new Error('Nom de modèle invalide.'), { status: 400 });
    const path = name.includes('/') ? name : `library/${name}`;
    const { value } = await cached(`tags:${name}`, async () => parseOllamaTags(await request(`${OLLAMA}/${path}/tags`, 'text'), name), force);
    return value;
  }

  return { gguf, ollama, ollamaTags, ggufFiles, fileFacts };
}

module.exports = { createLiveCatalog, quantGroups, recommendQuant, splitParts, isContinuationPart, parseOllamaLibrary, parseOllamaTags };
