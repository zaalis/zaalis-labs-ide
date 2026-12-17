'use strict';

// MCP directory: a short list of well-known servers, plus a live search of the
// official MCP registry (registry.modelcontextprotocol.io). Every entry comes
// out in the shape the settings form saves, so adding one is a single click.

const REGISTRY = 'https://registry.modelcontextprotocol.io/v0/servers';

// auth: 'oauth' signs in through the browser, 'token' needs a key pasted in,
// 'none' works as is. Programs (stdio) need Node.js (npx) or uv (uvx).
const CURATED = [
  { id: 'context7', name: 'Context7', category: 'Développement', description: 'Documentation à jour de milliers de bibliothèques et frameworks.', transport: 'http', endpoint: 'https://mcp.context7.com/mcp', auth: 'none' },
  { id: 'deepwiki', name: 'DeepWiki', category: 'Développement', description: 'Questions sur n’importe quel dépôt GitHub public, réponses documentées.', transport: 'http', endpoint: 'https://mcp.deepwiki.com/mcp', auth: 'none' },
  { id: 'github', name: 'GitHub', category: 'Développement', description: 'Dépôts, issues, pull requests, actions (jeton GitHub personnel).', transport: 'http', endpoint: 'https://api.githubcopilot.com/mcp/', auth: 'token', tokenHint: 'Jeton GitHub (github.com/settings/tokens)' },
  { id: 'notion', name: 'Notion', category: 'Productivité', description: 'Pages, bases de données et recherche dans votre espace Notion.', transport: 'http', endpoint: 'https://mcp.notion.com/mcp', auth: 'oauth' },
  { id: 'linear', name: 'Linear', category: 'Gestion de projet', description: 'Tickets, projets et cycles Linear.', transport: 'http', endpoint: 'https://mcp.linear.app/mcp', auth: 'oauth' },
  { id: 'atlassian', name: 'Atlassian (Jira, Confluence)', category: 'Gestion de projet', description: 'Tickets Jira et pages Confluence.', transport: 'http', endpoint: 'https://mcp.atlassian.com/v1/sse', auth: 'oauth' },
  { id: 'sentry', name: 'Sentry', category: 'Observabilité', description: 'Erreurs, issues et performances de vos applications.', transport: 'http', endpoint: 'https://mcp.sentry.dev/mcp', auth: 'oauth' },
  { id: 'huggingface', name: 'Hugging Face', category: 'IA', description: 'Modèles, jeux de données, Spaces et articles.', transport: 'http', endpoint: 'https://huggingface.co/mcp', auth: 'oauth' },
  { id: 'vercel', name: 'Vercel', category: 'Déploiement', description: 'Projets, déploiements et journaux Vercel.', transport: 'http', endpoint: 'https://mcp.vercel.com', auth: 'oauth' },
  { id: 'supabase', name: 'Supabase', category: 'Base de données', description: 'Projets, tables, requêtes SQL et fonctions Supabase.', transport: 'http', endpoint: 'https://mcp.supabase.com/mcp', auth: 'oauth' },
  { id: 'stripe', name: 'Stripe', category: 'Paiement', description: 'Clients, paiements, abonnements (clé API restreinte conseillée).', transport: 'http', endpoint: 'https://mcp.stripe.com', auth: 'oauth' },
  { id: 'playwright', name: 'Playwright', category: 'Navigateur', description: 'Pilote un navigateur réel : pages, clics, formulaires, captures.', transport: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@latest'], auth: 'none', requires: 'Node.js' },
  { id: 'chrome-devtools', name: 'Chrome DevTools', category: 'Navigateur', description: 'Débogage, réseau et performances dans Chrome.', transport: 'stdio', command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'], auth: 'none', requires: 'Node.js' },
  { id: 'filesystem', name: 'Fichiers', category: 'Système', description: 'Lecture et écriture dans les dossiers que vous indiquez.', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '~'], auth: 'none', requires: 'Node.js' },
  { id: 'memory', name: 'Mémoire (graphe)', category: 'Système', description: 'Mémoire persistante sous forme de graphe de connaissances.', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'], auth: 'none', requires: 'Node.js' },
  { id: 'sequential-thinking', name: 'Réflexion séquentielle', category: 'Raisonnement', description: 'Décompose un problème en étapes révisables.', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking'], auth: 'none', requires: 'Node.js' },
  { id: 'fetch', name: 'Fetch', category: 'Web', description: 'Télécharge une page web et la convertit en Markdown.', transport: 'stdio', command: 'uvx', args: ['mcp-server-fetch'], auth: 'none', requires: 'uv (Python)' },
  { id: 'git', name: 'Git', category: 'Développement', description: 'Historique, diff, branches et commits d’un dépôt local.', transport: 'stdio', command: 'uvx', args: ['mcp-server-git'], auth: 'none', requires: 'uv (Python)' },
];

const short = (value, max) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
function idFrom(name) { return short(name, 120).toLowerCase().split('/').pop().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'mcp'; }

// One registry entry -> one installable entry (or null if none fits).
function fromRegistry(item) {
  const server = item && item.server;
  if (!server || typeof server.name !== 'string') return null;
  const meta = (item._meta && item._meta['io.modelcontextprotocol.registry/official']) || {};
  if (meta.status && meta.status !== 'active') return null;
  const base = {
    id: idFrom(server.title || server.name), name: short(server.title || server.name, 120), registryName: server.name,
    description: short(server.description, 300), version: short(server.version, 40), category: 'Registre officiel',
    website: short(server.websiteUrl || (server.repository && server.repository.url) || '', 300),
  };
  const remote = (server.remotes || []).find((entry) => entry && /^https:\/\//.test(entry.url || '') && ['streamable-http', 'sse'].includes(entry.type) && !/\{[^}]+\}/.test(entry.url));
  if (remote) {
    const header = (remote.headers || []).find((entry) => entry && /authorization/i.test(entry.name || '') && entry.isRequired);
    return { ...base, transport: 'http', endpoint: remote.url, auth: header ? 'token' : 'oauth-or-none', tokenHint: header ? short(header.description, 160) : '' };
  }
  for (const pkg of server.packages || []) {
    if (!pkg || (pkg.transport && pkg.transport.type && pkg.transport.type !== 'stdio')) continue;
    const id = String(pkg.identifier || '');
    if (!/^[A-Za-z0-9@][A-Za-z0-9@/._:-]{0,200}$/.test(id)) continue;
    const version = pkg.version && /^[A-Za-z0-9._+-]{1,40}$/.test(pkg.version) ? pkg.version : '';
    const env = {};
    for (const variable of (pkg.environmentVariables || []).slice(0, 16)) if (variable && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(variable.name || '')) env[variable.name] = '';
    const required = (pkg.environmentVariables || []).filter((variable) => variable && variable.isRequired).map((variable) => variable.name).slice(0, 16);
    const extra = (pkg.packageArguments || []).filter((arg) => arg && arg.type === 'positional' && typeof arg.value === 'string').map((arg) => arg.value).slice(0, 8);
    if (pkg.registryType === 'npm') return { ...base, transport: 'stdio', command: 'npx', args: ['-y', version ? `${id}@${version}` : id, ...extra], env, requiredEnv: required, auth: required.length ? 'env' : 'none', requires: 'Node.js' };
    if (pkg.registryType === 'pypi') return { ...base, transport: 'stdio', command: 'uvx', args: [version ? `${id}==${version}` : id, ...extra], env, requiredEnv: required, auth: required.length ? 'env' : 'none', requires: 'uv (Python)' };
    if (pkg.registryType === 'oci') return { ...base, transport: 'stdio', command: 'docker', args: ['run', '-i', '--rm', ...Object.keys(env).flatMap((name) => ['-e', name]), version && !id.includes(':') ? `${id}:${version}` : id, ...extra], env, requiredEnv: required, auth: required.length ? 'env' : 'none', requires: 'Docker' };
  }
  return null;
}

async function search(query, { limit = 30 } = {}) {
  const text = short(query, 80);
  const curated = CURATED.filter((entry) => !text || `${entry.name} ${entry.description} ${entry.category}`.toLowerCase().includes(text.toLowerCase()));
  const url = new URL(REGISTRY);
  if (text) url.searchParams.set('search', text);
  url.searchParams.set('limit', String(Math.min(100, Math.max(1, limit * 2))));
  url.searchParams.set('version', 'latest');
  let registry = [];
  let error = '';
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'zaalis-ide' }, signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const seen = new Set(curated.map((entry) => entry.endpoint || entry.args?.join(' ')));
    for (const item of data.servers || []) {
      const entry = fromRegistry(item);
      const key = entry && (entry.endpoint || entry.args?.join(' '));
      if (!entry || seen.has(key)) continue;
      seen.add(key);
      registry.push(entry);
      if (registry.length >= limit) break;
    }
  } catch (failure) { error = `Registre MCP injoignable (${failure.message}).`; }
  return { curated, registry, error };
}

module.exports = { CURATED, fromRegistry, search };
