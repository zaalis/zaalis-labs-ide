//  STATE
// ==========================================================
const state = {
    agentMode: false,
    permissionMode: 'supervised', // supervised | semi | auto
    projectRoot: null,
    openFiles: {}, // { [filePath]: { name, content, unsaved } }
    activeFile: null, // filePath or null
    reasoningLevel: 0, // 0 = MIN, 1 = MED, 2 = MAX
    responseStyle: 'normal', // 'normal' | 'fast' | 'deep'  (/fast, /deep)
    config: {
        aiModel: 'codex',
        aiSubmodel: 'gpt-6.2-astra',
        ollamaUrl: 'http://127.0.0.1:11434',
        ollamaModel: 'qwen3:8b',
        ollamaModels: ['qwen3:8b', 'llama3.2', 'gemma3:4b', 'deepseek-r1:8b', 'qwen2.5-coder:7b'],
        ggufModels: [],        // installed local GGUF files (llama.cpp engine)
        ggufVariant: '',       // '' = auto-detect (cuda / vulkan / cpu)
        terminalProfile: '', // shell used only by the terminal opened from the UI
        catalogTarget: 'gguf',
        // ----- Appearance -----
        theme: 'system',       // 'system' | 'dark' | 'light'
        density: 'normal',     // 'normal' | 'compact'
        fontSize: 'normal',    // 'small' | 'normal' | 'large'
        fontFamily: 'system', // system | inter | humanist | mono
        // ----- Default models -----
        defaultAgentModel: 'codex',     // agents lead model preselected
        defaultReasoning: 0,            // 0 = MIN, 1 = MED, 2 = MAX
        defaultPermissionMode: 'supervised', // last chosen permission mode
        // ----- Project -----
        defaultProjectFolder: '',       // starting folder for the picker
        reopenLastProject: false,       // legacy (replaced by resumeSession)
        resumeSession: true,            // resume project, files, tab and conversations at launch
        // ----- Updates -----
        autoCheckUpdates: true,         // check for updates at startup
        updateChannel: 'stable',        // 'stable' | 'beta'
        rustAgentCore: true,            // shared Rust runtime; server keeps a rollback flag
        // ----- Advanced hardware (GGUF engine) -----
        ggufCtx: 16384,                 // default context size for the local engine
        ggufGpuLayers: '',              // '' = all layers on GPU; number = cap (VRAM limit)
        ggufToolMode: 'auto',           // auto | native | text (GGUF only)
        keys: { openai: '', anthropic: '', google: '', grok: '', mistral: '', moonshot: '' }
    },
    profile: { pseudo: 'Utilisateur', photo: '' },
    conversations: [],        // single-chat history
    currentConvId: null,
    chatHistory: [],          // API memory for the current chat [{role, content}]
    contextTokens: 0,         // provider-measured tokens of the last model call
    contextMeasured: false,   // true once a provider has reported that size
    agentConversations: [],   // agents-mode history (separate)
    currentAgentConvId: null,
    attachments: [], // [{ name, ext, isImage, url?, content }]
    language: 'fr' // 'fr' | 'en'
};

let legacyApiKeysForMigration = null;

// Sub-model options per provider — real/current API models only, NEWEST FIRST.
// The first entry of each list is the default selection when that provider is chosen.
const SUBMODELS = {
    codex:  ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-6-sol', 'gpt-daybreak-blue-latest', 'gpt-daybreak-red-latest', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.2', 'gpt-5.1', 'o3-mini', 'o1'],
    claude: ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-1', 'claude-opus-5', 'claude-fable-5', 'claude-opus-4-8', 'claude-sonnet-5', 'claude-haiku-4-5'],
    gemini: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview'],
    grok:   ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3', 'grok-4.20-multi-agent-0309', 'grok-4.20-0309-reasoning', 'grok-4.20-0309-non-reasoning', 'grok-build-0.1', 'grok-imagine-image-2.0', 'grok-imagine-image'],
    mistral:['mistral-large-4', 'mistral-medium-3-5', 'mistral-small-latest', 'mistral-large-latest', 'ministral-14b-2512', 'ministral-8b-2512', 'ministral-3b-2512', 'codestral-latest'],
    kimi:   ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed', 'kimi-k2.6'],
    local:  ['qwen3:8b', 'llama3.2', 'gemma3:4b', 'deepseek-r1:8b', 'qwen2.5-coder:7b'],
    gguf:   []   // populated from installed .gguf files via /api/gguf-models
};

// Human-friendly display names (dots, not dashes). Falls back to the raw id.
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
    'kimi-k2.7-code-highspeed': 'Kimi K2.7 Code HighSpeed', 'kimi-k2.6': 'Kimi K2.6'
};
function modelLabel(id) { return MODEL_LABELS[id] || id; }

// Maker names per provider, used to tell the model its own identity.
const PROVIDER_NAMES = { codex: 'OpenAI', claude: 'Anthropic', gemini: 'Google', grok: 'xAI', mistral: 'Mistral', kimi: 'Moonshot AI', local: 'Ollama', gguf: 'llama.cpp' };

// A short, honest identity line injected into the system prompt so the model
// can answer "which model are you?" accurately instead of dodging the question.
function modelIdentity(model, submodel, lang) {
    if (String(model || '').startsWith('compat:')) {
        // Gateways (OpenRouter, NIM…) host models from many makers: name the
        // model and the provider it goes through, nothing more.
        const via = (window.compatProviders || []).find(p => `compat:${p.id}` === model)?.label || model.slice(7);
        return lang === 'en'
            ? `\n\n[IDENTITY] You are the model "${submodel}", reached through ${via} inside zaalis IDE. If the user asks which model you are, answer honestly: "${submodel}". Never claim to be a different model.`
            : `\n\n[IDENTITÉ] Tu es le modèle « ${submodel} », utilisé via ${via} dans l'IDE zaalis. Si l'utilisateur demande quel modèle tu es, réponds honnêtement : « ${submodel} ». Ne prétends jamais être un autre modèle.`;
    }
    const isLocal = model === 'local' || model === 'gguf';
    const label = isLocal
        ? (typeof prettyModelLabel === 'function' ? prettyModelLabel(submodel) : submodel) || submodel
        : modelLabel(submodel);
    const provider = PROVIDER_NAMES[model] || '';
    // How the local model is being run, for an honest identity line.
    const runner = model === 'gguf'
        ? (lang === 'en' ? 'the built-in local engine (llama.cpp)' : 'le moteur local intégré (llama.cpp)')
        : (lang === 'en' ? 'Ollama' : 'Ollama');
    if (lang === 'en') {
        return isLocal
            ? `\n\n[IDENTITY] You are the local model "${label}" running through ${runner} inside zaalis IDE. If the user asks which model you are, answer honestly: "${label}" (local model). Never claim to be a different model.`
            : `\n\n[IDENTITY] You are "${label}", a model made by ${provider}, accessed through its official API inside zaalis IDE. If the user asks which model or version you are, answer honestly and directly: "${label}" by ${provider}. Never claim to be a different model or a different maker.`;
    }
    return isLocal
        ? `\n\n[IDENTITÉ] Tu es le modèle local « ${label} » exécuté via ${runner} dans l'IDE zaalis. Si l'utilisateur demande quel modèle tu es, réponds honnêtement : « ${label} » (modèle local). Ne prétends jamais être un autre modèle.`
        : `\n\n[IDENTITÉ] Tu es « ${label} », un modèle conçu par ${provider}, utilisé via son API officielle dans l'IDE zaalis. Si l'utilisateur demande quel modèle ou quelle version tu es, réponds honnêtement et directement : « ${label} » de ${provider}. Ne prétends jamais être un autre modèle ni un autre éditeur.`;
}

// Context window (tokens) per model — aligned with official developer API key limits.
const CONTEXT_WINDOWS = {
    codex: {
        'gpt-6.2-astra': 1050000, 'gpt-6.2-sol': 1050000, 'gpt-6-astra': 1050000, 'gpt-6.1-sol': 1050000, 'gpt-6.1-terra': 1050000, 'gpt-6-luna': 1050000, 'gpt-6-sol': 1050000, 'gpt-daybreak-blue-latest': 1050000, 'gpt-daybreak-red-latest': 400000, 'gpt-5.6-sol': 1050000,
        'gpt-5.6-terra': 1050000,
        'gpt-5.6-luna': 1050000,
        'gpt-5.5': 1050000,
        'gpt-5.4': 1050000,
        'gpt-5.4-mini': 400000,
        'gpt-5.4-nano': 400000,
        'gpt-5.2': 400000,
        'gpt-5.1': 400000,
        'gpt-4.5': 128000,
        'o3-mini': 200000,
        'o1': 200000,
        'gpt-4o-mini': 128000,
        'gpt-3.5-turbo': 16385,
        'gpt-4': 8192,
        _default: 128000
    },
    claude: {
        'claude-fable-5-2': 1000000,
        'claude-opus-5-6': 1000000,
        'claude-sonnet-5-6': 1000000,
        'claude-opus-5-5': 1000000,
        'claude-sonnet-5-5': 1000000,
        'claude-haiku-5-5': 1000000,
        'claude-fable-5-1': 1000000,
        'claude-opus-5': 1000000,
        'claude-fable-5': 1000000,
        'claude-opus-4-8': 1000000,
        'claude-sonnet-5': 1000000,
        'claude-opus-4-6': 1000000, 'claude-sonnet-4-6': 1000000, 'claude-opus-4-7': 1000000, 'claude-haiku-4-5': 200000,
        _default: 200000
    },
    gemini: {
        'gemini-4-neon': 1048576,
        'gemini-4-carbon': 1048576,
        'gemini-4-argon': 1048576,
        'gemini-4-hydrogen': 1048576,
        'gemini-3.8-flash': 1048576,
        'gemini-3.5-flash': 1048576,
        'gemini-3.1-pro-preview': 1048576,
        'gemini-3.1-flash-lite': 1048576,
        'gemini-3-flash-preview': 1048576,
        'gemini-2.5-pro': 1048576,
        'gemini-2.5-flash': 1048576,
        'gemini-2.5-flash-lite': 1048576,
        _default: 1048576
    },
    grok: {
        'grok-4.7': 500000,
        'grok-4.6': 500000,
        'grok-4.5': 500000,
        'grok-4.3': 1000000,
        'grok-4.20-multi-agent-0309': 1000000,
        'grok-4.20-0309-reasoning': 1000000,
        'grok-4.20-0309-non-reasoning': 1000000,
        'grok-build-0.1': 256000,
        'grok-imagine-image-2.0': 1024,
        'grok-imagine-image-quality': 1024,
        'grok-imagine-image': 1024,
        _default: 1000000
    },
    mistral: {
        'mistral-large-4': 1000000,
        'mistral-medium-3-5': 256000,
        'mistral-small-latest': 256000,
        'mistral-large-latest': 256000,
        'ministral-14b-2512': 256000,
        'ministral-8b-2512': 256000,
        'ministral-3b-2512': 256000,
        'codestral-latest': 128000,
        _default: 256000
    },
    kimi: {
        'kimi-k3.1-pro': 1000000,
        'kimi-k3.1-pro-highspeed': 1000000,
        'kimi-k3': 1000000,
        'kimi-k2.7-code': 256000,
        'kimi-k2.7-code-highspeed': 256000,
        'kimi-k2.6': 256000,
        _default: 256000
    },
    local: {
        _default: 8000
    },
    gguf: {
        _default: 16384  // matches the engine's --ctx-size
    }
};
function contextWindow(model, submodel) {
    const family = ({ 'compat:claude-code': 'claude', 'compat:chatgpt': 'codex', 'compat:xai-sub': 'grok' })[model] || model;
    const m = CONTEXT_WINDOWS[family] || {};
    if (model === 'gguf') return clampGgufCtx(state.config && state.config.ggufCtx);
    // The server catalog is the reference; this table only covers startup.
    const caps = window.ZaalisWorkspace?.getCapabilities?.(model, submodel);
    if (caps && Number(caps.contextWindow) > 0) return Number(caps.contextWindow);
    const s = (submodel || '').toLowerCase().trim();
    if (model === 'compat:claude-code' && s.endsWith('[1m]')) return 1000000;
    if (Object.hasOwn(m, s)) return m[s];
    // Sort keys by length descending to match longest exact substring/prefix first (e.g. gpt-5.5 before gpt-5)
    const keys = Object.keys(m).filter(k => k !== '_default').sort((a, b) => b.length - a.length);
    for (const k of keys) {
        if (s.startsWith(k + '-') || s === k + '[1m]') return m[k];
    }
    return m._default || 128000;
}
function clampGgufCtx(value) {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n) || n <= 0) return 16384;
    return Math.max(512, Math.min(131072, n));
}
// Rough safety margin used only to trim history sent to small local models.
// It is never displayed: every visible token count comes from the provider.
function estimateTokens(text) { return Math.ceil(((text || '') + '').length / 4); }
function fmtTokens(n) {
    // Round to at most 2 decimals and drop trailing zeros so 1 050 000 -> "1.05M"
    // (not "1.1M"), 1 000 000 -> "1M", 400 000 -> "400k".
    if (n >= 1000000) {
        return parseFloat((n / 1000000).toFixed(2)) + 'M';
    }
    return n >= 1000 ? parseFloat((n / 1000).toFixed(1)) + 'k' : String(n);
}

// ==========================================================
//  PERMISSION MODES (Claude-Code-style)
// ==========================================================
// supervised : ask before every write/edit/run         (UI selector)
// semi     ?  : write/edit auto, ask before run          (UI selector)
// auto     ?  : everything auto, ask only for dangerous  (UI selector)
// plan     ?  : read/search only, NEVER write or run     (/plan, /permissions)
// read-only  : read/search only, NEVER write or run     (/permissions)
// bypass   ?  : everything, no confirmation at all        (/permissions, danger)
const PERMISSION_MODES = ['read-only', 'plan', 'supervised', 'semi', 'auto', 'bypass'];
const PERMISSION_LABELS = {
    'read-only': { fr: 'Lecture seule', en: 'Read-only' },
    plan:        { fr: 'Plan',          en: 'Plan' },
    supervised:  { fr: 'Supervisé',     en: 'Supervised' },
    semi:        { fr: 'Semi-auto',     en: 'Semi-auto' },
    auto:        { fr: 'Autonome',      en: 'Autonomous' },
    bypass:      { fr: 'Ignorer les permissions', en: 'Ignore permissions' }
};
function permissionLabel(mode, lang) {
    const m = PERMISSION_LABELS[mode] || PERMISSION_LABELS.supervised;
    return (lang === 'en') ? m.en : m.fr;
}
// read-only + plan forbid any file write or command execution.
function isReadOnlyMode() {
    return state.permissionMode === 'plan' || state.permissionMode === 'read-only';
}

// Destructive command detection (mirrors Claude Code's safe-guards). Used to
// force a confirmation even in auto mode, and to block in plan/read-only.
function isDangerousCommand(cmd) {
    const c = String(cmd || '');
    const pats = [
        // Only what would wreck the PC or shared history: autonomous mode
        // runs everything else (rm -rf build, git reset, npm publish…).
        /\b(?:rm|rmdir|rd|del|erase|remove-item|ri)\b[^|;&]*?\s["']?(?:\/\*?|~[\\/]?|\$home|%userprofile%|\$env:userprofile|[a-z]:[\\/]?\*?|[a-z]:[\\/](?:windows|program files)[^\s"']*|[a-z]:[\\/]users(?:[\\/][^\\/\s"']+)?(?:[\\/](?:desktop|bureau|documents|downloads|pictures|images|music|videos|onedrive))?[\\/]?|\/(?:c|d|e)\/?|\/(?:etc|usr|bin|boot|home|users)(?:\/[^\/\s]+)?\/?)["']?(?=\s|$)/i,
        /\bformat\s+[a-z]:/i, /\bmkfs\b/i, /\bdiskpart\b/i, /\b(?:clear-disk|format-volume|initialize-disk)\b/i,
        /\b(?:shutdown|reboot|poweroff|stop-computer|restart-computer)\b/i,
        /\bgit\s+push\b[\s\S]*(?:--force\b|\s-f\b|--force-with-lease|\s\+\S)/i
    ];
    return pats.some((re) => re.test(c));
}

