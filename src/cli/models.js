'use strict';

// Models, reasoning effort and permission level of the CLI.
const { bold, brand, dim, gray, green, yellow } = require('./terminal-text');
const { authed, prompt, saveSession, session } = require('./connection');

// ---------------------------------------------------------------------------
// Models — sub-model lists + display names mirror the IDE (state.js), newest
// first; the first entry of each list is that provider's default.
// ---------------------------------------------------------------------------
const SUBMODELS = {
  codex:  ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-6-sol', 'gpt-daybreak-blue-latest', 'gpt-daybreak-red-latest', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.2', 'gpt-5.1', 'o3-mini', 'o1'],
  claude: ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-1', 'claude-opus-5', 'claude-fable-5', 'claude-opus-4-8', 'claude-sonnet-5', 'claude-haiku-4-5'],
  gemini: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview'],
  grok:   ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3', 'grok-4.20-multi-agent-0309', 'grok-4.20-0309-reasoning', 'grok-4.20-0309-non-reasoning', 'grok-build-0.1', 'grok-imagine-image-2.0', 'grok-imagine-image'],
  mistral:['mistral-large-4', 'mistral-medium-3-5', 'mistral-small-latest', 'mistral-large-latest', 'ministral-14b-2512', 'ministral-8b-2512', 'ministral-3b-2512', 'codestral-latest'],
  kimi:   ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed', 'kimi-k2.6'],
};
const MODEL_LABELS = {
  'gpt-6.3-astra': 'GPT-6.3 Astra', 'gpt-6.2-astra': 'GPT-6.2 Astra', 'gpt-6.2-sol': 'GPT-6.2 Sol', 'gpt-6-astra': 'GPT-6 Astra', 'gpt-6.1-sol': 'GPT-6.1 Sol', 'gpt-6.1-terra': 'GPT-6.1 Terra', 'gpt-6-luna': 'GPT-6 Luna', 'gpt-6-sol': 'GPT-6 Sol', 'gpt-daybreak-blue-latest': 'Daybreak Blue', 'gpt-daybreak-red-latest': 'Daybreak Red', 'gpt-5.6-sol': 'GPT-5.6 Sol', 'gpt-5.6-terra': 'GPT-5.6 Terra', 'gpt-5.6-luna': 'GPT-5.6 Luna',
  'gpt-5.5': 'GPT-5.5', 'gpt-5.4': 'GPT-5.4', 'gpt-5.4-mini': 'GPT-5.4 mini', 'gpt-5.4-nano': 'GPT-5.4 nano',
  'gpt-5.2': 'GPT-5.2', 'gpt-5.1': 'GPT-5.1', 'o3-mini': 'o3-mini', 'o1': 'o1', 'gpt-4o-mini': 'GPT-4o mini',
  'gpt-3.5-turbo': 'GPT-3.5 Turbo', 'gpt-4': 'GPT-4',
  'claude-fable-5-2': 'Claude Fable 5.2', 'claude-opus-5-6': 'Claude Opus 5.6', 'claude-sonnet-5-6': 'Claude Sonnet 5.6', 'claude-opus-5-5': 'Claude Opus 5.5', 'claude-sonnet-5-5': 'Claude Sonnet 5.5', 'claude-haiku-5-5': 'Claude Haiku 5.5', 'claude-fable-5-1': 'Claude Fable 5.1', 'claude-opus-5': 'Claude Opus 5', 'claude-fable-5': 'Claude Fable 5', 'claude-opus-4-8': 'Claude Opus 4.8', 'claude-sonnet-5': 'Claude Sonnet 5', 'claude-haiku-4-5': 'Claude Haiku 4.5',
  'gemini-4-neon': 'Gemini 4 Neon', 'gemini-4-carbon': 'Gemini 4 Carbon', 'gemini-4-argon': 'Gemini 4 Argon', 'gemini-4-hydrogen': 'Gemini 4 Hydrogen', 'gemini-3.8-flash': 'Gemini 3.8 Flash', 'gemini-3.5-flash': 'Gemini 3.5 Flash', 'gemini-3.1-pro-preview': 'Gemini 3.1 Pro Preview',
  'gemini-3.1-flash-lite': 'Gemini 3.1 Flash-Lite', 'gemini-3-flash-preview': 'Gemini 3 Flash Preview',
  'gemini-2.5-pro': 'Gemini 2.5 Pro', 'gemini-2.5-flash': 'Gemini 2.5 Flash', 'gemini-2.5-flash-lite': 'Gemini 2.5 Flash-Lite',
  'grok-4.7': 'Grok 4.7', 'grok-4.6': 'Grok 4.6', 'grok-4.5': 'Grok 4.5', 'grok-4.3': 'Grok 4.3', 'grok-4.20-multi-agent-0309': 'Grok 4.20 Multi-Agent',
  'grok-4.20-0309-reasoning': 'Grok 4.20 Reasoning', 'grok-4.20-0309-non-reasoning': 'Grok 4.20 Non-Reasoning',
  'grok-build-0.1': 'Grok Build 0.1', 'grok-imagine-image-2.0': 'Grok Imagine Image 2.0', 'grok-imagine-image-quality': 'Grok Imagine Image Quality', 'grok-imagine-image': 'Grok Imagine Image',
  'mistral-large-4': 'Mistral Large 4', 'mistral-medium-3-5': 'Mistral Medium 3.5', 'mistral-small-latest': 'Mistral Small 4',
  'mistral-large-latest': 'Mistral Large (latest)', 'ministral-14b-2512': 'Ministral 3 14B',
  'ministral-8b-2512': 'Ministral 3 8B', 'ministral-3b-2512': 'Ministral 3 3B', 'codestral-latest': 'Codestral 25.08',
  'kimi-k3.1-pro': 'Kimi K3.1 Pro', 'kimi-k3.1-pro-highspeed': 'Kimi K3.1 Pro HighSpeed', 'kimi-k3': 'Kimi K3', 'kimi-k2.7-code': 'Kimi K2.7 Code',
  'kimi-k2.7-code-highspeed': 'Kimi K2.7 Code HighSpeed', 'kimi-k2.6': 'Kimi K2.6',
};
function modelLabel(id) { return MODEL_LABELS[id] || id; }

const CLOUD = [
  { id: 'claude',  label: 'Claude',       keyName: 'anthropic', submodel: SUBMODELS.claude[0] },
  { id: 'codex',   label: 'GPT (OpenAI)', keyName: 'openai',    submodel: SUBMODELS.codex[0] },
  { id: 'gemini',  label: 'Gemini',       keyName: 'google',    submodel: SUBMODELS.gemini[0] },
  { id: 'grok',    label: 'Grok',         keyName: 'grok',      submodel: SUBMODELS.grok[0] },
  { id: 'mistral', label: 'Mistral',      keyName: 'mistral',   submodel: SUBMODELS.mistral[0] },
  { id: 'kimi',    label: 'Kimi (Moonshot AI)', keyName: 'moonshot', submodel: SUBMODELS.kimi[0] },
];

async function gatherModels() {
  const out = { cloud: [], ollama: [], gguf: [] };
  const cloud = await authed('GET', '/api/cloud-models').catch(() => ({}));
  Object.assign(SUBMODELS, cloud.json?.catalogs || {});
  const keysR = await authed('GET', '/api/keys');
  const keys = (keysR.json && keysR.json.keys) || {};
  out.cloud = CLOUD.map((m) => ({ ...m, ready: !!keys[m.keyName]?.set }));
  try {
    const providers = (await authed('GET', '/api/compat/providers')).json?.providers || [];
    for (const p of providers) {
      let models = p.oauth === 'chatgpt' || p.claudeCode ? [] : p.models || [];
      if (p.configured) {
        const catalogue = await authed('GET', '/api/compat/models?provider=' + encodeURIComponent(p.id));
        if (Array.isArray(catalogue.json?.models)) models = catalogue.json.models;
        if (catalogue.json?.labels) Object.assign(MODEL_LABELS, catalogue.json.labels);
      }
      const id = 'compat:' + p.id; SUBMODELS[id] = models;
      out.cloud.push({id,label:p.label,models,submodel:models[0],ready:p.configured,oauth:p.oauth});
    }
  } catch (error) { console.error('Catalogue compatible indisponible : ' + error.message); }
  try {
    const o = await authed('GET', '/api/ollama-models');
    out.ollama = (o.json && o.json.models) || [];
  } catch { /* unavailable: the previous state is kept */ }
  try {
    const g = await authed('GET', '/api/gguf-models');
    out.gguf = (g.json && (g.json.models || g.json.installed)) || [];
  } catch { /* unavailable: the previous state is kept */ }
  return out;
}

async function listModels() {
  const m = await gatherModels();
  console.log('\n' + bold('Modèles disponibles'));
  console.log(brand('  ☁  Cloud'));
  for (const x of m.cloud) {
    // Keep the interactive catalogue readable in a standard console.
    const desktopSubscription = ['compat:claude-code', 'compat:antigravity'].includes(x.id);
    if (process.stdout.isTTY && !x.ready && !x.oauth && x.id.startsWith('compat:') && !desktopSubscription) continue;
    const mark = x.ready ? green('●') : gray('○');
    const note = x.ready ? '' : dim(desktopSubscription ? '  (connexion dans les paramètres Zaalis)' :
      x.oauth ? '  (connexion requise : /connect ' + x.oauth + ')' : '  (pas de clé API)');
    console.log(`     ${mark} ${x.label}  ${dim('[' + x.id + ']')}${note}`);
    if (!x.ready) continue;
    const variants = (x.models || SUBMODELS[x.id] || [])
      .map((id, i) => (i === 0 ? bold(modelLabel(id)) : modelLabel(id)))
      .join(dim(', '));
    if (variants) console.log(`        ${dim('versions: ')}${variants}`);
  }
  console.log(brand('  💻 Local — Ollama'));
  if (m.ollama.length) m.ollama.forEach((n) => console.log(`     ${green('●')} ${n}  ${dim('[local]')}`));
  else console.log(dim('     (aucun — voir `zaalis pull <modèle>`)'));
  console.log(brand('  📦 Local — GGUF'));
  if (m.gguf.length) m.gguf.forEach((n) => console.log(`     ${green('●')} ${typeof n === 'string' ? n : n.name}  ${dim('[gguf]')}`));
  else console.log(dim('     (aucun)'));
  console.log('');
}

function currentModelLabel() {
  const id = session.model || 'claude';
  const cloud = CLOUD.find((c) => c.id === id);
  if (cloud) return modelLabel(session.submodel || cloud.submodel);
  return session.submodel || id;
}

function normalizeModelQuery(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_.:]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function modelEntryMatches(entry, query) {
  const q = normalizeModelQuery(query);
  if (!q) return false;
  const values = [
    entry.model,
    entry.submodel,
    entry.label,
    modelLabel(entry.submodel),
    `${entry.model}-${entry.submodel || ''}`,
  ];
  return values.some((v) => {
    const n = normalizeModelQuery(v);
    return n && (n === q || n.includes(q) || q.includes(n));
  });
}

async function chooseModel(arg) {
  const m = await gatherModels();
  const flat = [];
  m.cloud.forEach((x) => {
    const subs = x.models || SUBMODELS[x.id] || [x.submodel];
    subs.forEach((submodel, index) => flat.push({
      model: x.id,
      submodel,
      label: `${x.label} / ${modelLabel(submodel)} ${dim('[' + submodel + ']')}`,
      ready: x.ready,
      providerDefault: index === 0,
    }));
  });
  m.ollama.forEach((n) => flat.push({ model: 'local', submodel: n, label: `${n} ${dim('[local]')}`, ready: true }));
  m.gguf.forEach((n) => { const name = typeof n === 'string' ? n : n.name; flat.push({ model: 'gguf', submodel: name, label: `${name} ${dim('[gguf]')}`, ready: true }); });

  // Direct switch: `/model grok`, `/model grok-4.3`, `/model "Grok 4.3"` or `/model qwen...`.
  if (arg) {
    const provider = normalizeModelQuery(arg);
    const exact = flat.filter(f => normalizeModelQuery(f.submodel) === provider);
    const hit = exact.find(f => f.ready) || exact[0]
      || flat.find((f) => f.providerDefault && normalizeModelQuery(f.model) === provider)
      || flat.find((f) => modelEntryMatches(f, arg));
    if (hit) { session.model = hit.model; session.submodel = hit.submodel; saveSession(session); console.log(green('✓ ') + 'Modèle : ' + currentModelLabel()); return; }
    console.log(brand('✗ ') + `Modèle introuvable : ${arg}`); return;
  }

  console.log('\n' + bold('Choisir un modèle') + dim('  (numéro puis Entrée)'));
  flat.forEach((f, i) => console.log(`  ${String(i + 1).padStart(2)}. ${f.label}${f.ready ? '' : dim('  (pas de clé)')}`));
  const ans = await prompt('\n› ');
  const idx = parseInt(ans, 10) - 1;
  if (idx >= 0 && idx < flat.length) {
    const f = flat[idx];
    session.model = f.model; session.submodel = f.submodel; saveSession(session);
    console.log(green('✓ ') + 'Modèle : ' + currentModelLabel());
  }
}

// ---------------------------------------------------------------------------
// Effort / reasoning — mirrors the IDE's REASONING_MODES per model family.
// `level` is the index sent to the server (0 = off, higher = more thinking).
// ---------------------------------------------------------------------------
const EFFORT = {
  claude:  [{ label: 'OFF', level: 0 }, { label: 'LOW', level: 1 }, { label: 'MED', level: 2 }, { label: 'HIGH', level: 3 }, { label: 'MAX', level: 4 }],
  gemini:  [{ label: 'OFF', level: 0 }, { label: 'LOW', level: 1 }, { label: 'MED', level: 2 }, { label: 'MAX', level: 3 }],
  grok:    [{ label: 'OFF', level: 0 }, { label: 'MED', level: 2 }, { label: 'MAX', level: 3 }],
  codex:   [{ label: 'LOW', level: 1 }, { label: 'MED', level: 2 }, { label: 'HIGH', level: 3 }],
  mistral: [{ label: 'OFF', level: 0 }, { label: 'ON', level: 1 }],
  kimi:    [{ label: 'LOW', level: 0 }, { label: 'HIGH', level: 1 }, { label: 'MAX', level: 2 }],
  local:   [{ label: 'OFF', level: 0 }, { label: 'MED', level: 1 }, { label: 'MAX', level: 2 }],
  gguf:    [{ label: 'OFF', level: 0 }, { label: 'MED', level: 1 }, { label: 'MAX', level: 2 }],
};
const terminalEfforts = new Map();
function effortListFor(modelId, submodel = session.submodel) {
  return terminalEfforts.get(JSON.stringify([modelId, submodel])) || EFFORT[modelId]
    || [{ label: 'Par défaut', level: session.model === modelId ? session.reasoningLevel || 0 : 0 }];
}
async function loadEfforts(provider, model) {
  const result = await authed('GET', '/api/model-capabilities?' + new URLSearchParams({ provider, model }));
  const levels = result.json?.reasoning?.levels || [];
  const choices = levels.map(item => ({ label: item.label, level: item.value }));
  if (!choices.length) choices.push({ label: 'Par défaut', level: 0 });
  terminalEfforts.set(JSON.stringify([provider, model]), choices);
  return choices;
}
function currentEffort() {
  const list = effortListFor(session.model || 'claude');
  if (session.model?.startsWith('compat:')) return list.find(e => e.level === session.reasoningLevel) || list[0];
  return list.find((e) => e.level === session.reasoningLevel)
    || list.find((e) => e.label === 'MED') || list[Math.floor(list.length / 2)] || list[0];
}

// ---------------------------------------------------------------------------
// Permission level the AI runs under (matters once the coding mode lands).
// Cycled LIVE with Shift+Tab — no Enter, selecting is validating. Labels match
// the IDE's PERMISSION_LABELS (state.js).
// ---------------------------------------------------------------------------
const PERMISSIONS = [
  { id: 'plan',       label: 'Plan',      paint: (s) => green(s),  desc: 'lecture seule — propose sans modifier' },
  { id: 'supervised', label: 'Supervisé', paint: (s) => brand(s),  desc: 'demande avant chaque action' },
  { id: 'semi',       label: 'Semi-auto', paint: (s) => brand(s),  desc: 'fichiers auto, commandes validées' },
  { id: 'auto',       label: 'Autonome',  paint: (s) => yellow(s), desc: 'agit sans demander' },
];
function currentPermission() {
  return PERMISSIONS.find((p) => p.id === session.permissionMode) || PERMISSIONS[1];
}
function cyclePermission() {
  const i = PERMISSIONS.findIndex((p) => p.id === currentPermission().id);
  session.permissionMode = PERMISSIONS[(i + 1) % PERMISSIONS.length].id;
  saveSession(session);
}

module.exports = { PERMISSIONS, SUBMODELS, chooseModel, currentEffort, currentModelLabel, currentPermission, cyclePermission, gatherModels, listModels, loadEfforts, modelLabel };
