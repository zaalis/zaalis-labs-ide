//  SETTINGS MODAL
// ==========================================================
const SETTINGS_SECTION_TITLES = {
    general: 'settings-general-title',
    api: 'settings-api-keys-title',
    mcp: 'MCP',
    vm: 'settings-vm-title',
    tokens: 'Tokens',
    integrations: 'settings-integrations-title',
    appearance: 'settings-appearance-title',
    models: 'settings-models-title',
    hardware: 'settings-hardware-title',
    project: 'settings-project-title',
    privacy: 'settings-privacy-title',
    updates: 'settings-updates-title',
    backup: 'settings-backup-title'
};

function setSettingsSection(section) {
    if (window.ZaalisSettings?.navigate(section)) return;
    const key = SETTINGS_SECTION_TITLES[section] ? section : 'general';
    $$('.settings-nav-item').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.settingsSection === key);
    });
    $$('.settings-pane').forEach(pane => {
        pane.classList.toggle('active', pane.dataset.settingsPane === key);
    });
    const title = $('#settings-active-title');
    if (title) {
        const i18nKey = SETTINGS_SECTION_TITLES[key];
        if (key === 'mcp' || key === 'tokens') title.removeAttribute('data-i18n');
        else title.dataset.i18n = i18nKey;
        title.textContent = TRANSLATIONS[state.language || 'fr']?.[i18nKey] || i18nKey;
        if (key === 'vm') window.ZaalisVM?.settings();
        if (key === 'tokens') window.ZaalisTokenProfile?.mount();
        if (key === 'integrations') window.ZaalisIntegrations?.settings();
    }
}

$$('.settings-nav-item').forEach(btn => {
    btn.addEventListener('click', () => setSettingsSection(btn.dataset.settingsSection));
});

// Small toast helper (title-less) on top of showToast().
function toast(msg, opts) {
    if (typeof showToast === 'function') showToast('', msg, Object.assign({ icon: '✓', duration: 4000 }, opts || {}));
}

// ----- Appearance: apply theme / density / font size to the whole app -----
function applyAppearance() {
    const c = state.config;
    window.ZaalisUI.appearance();
    document.body.classList.toggle('density-compact', c.density === 'compact');
    document.body.classList.remove('font-small', 'font-large');
    if (c.fontSize === 'small') document.body.classList.add('font-small');
    else if (c.fontSize === 'large') document.body.classList.add('font-large');
}

// IDs of the settings <select> elements that should render as rounded custom
// dropdowns (opening downward).
const SETTINGS_SELECT_IDS = [
    'settings-lang-select', 'settings-terminal-profile', 'gguf-variant-select', 'gguf-ngl-select', 'gguf-tools-select',
    'settings-theme-select', 'settings-density-select', 'settings-fontsize-select', 'settings-fontfamily-select',
    'settings-default-reasoning-select', 'settings-default-permission-select', 'settings-channel-select'
];
let _settingsSelectsReady = false;
let terminalProfiles = [];
let defaultTerminalProfile = '';
function terminalProfileDefault() {
    return terminalProfiles.find(profile => profile.id === defaultTerminalProfile && profile.available)?.id
        || terminalProfiles.find(profile => profile.available)?.id
        || terminalProfiles[0]?.id
        || 'cmd';
}
function initSettingsCustomSelects() {
    if (_settingsSelectsReady) return;
    if (typeof createCustomSelect !== 'function') return;
    SETTINGS_SELECT_IDS.forEach(id => { if ($('#' + id)) createCustomSelect(id, { dropDown: true }); });
    _settingsSelectsReady = true;
}

function sharedHardwareConfigPayload() {
    const c = state.config || {};
    return {
        ollamaUrl: (c.ollamaUrl || 'http://127.0.0.1:11434').trim(),
        ollamaModel: c.ollamaModel || 'qwen3:8b',
        ggufCtx: clampGgufCtx(c.ggufCtx || 16384),
        ggufVariant: c.ggufVariant || '',
        ggufGpuLayers: (c.ggufGpuLayers === undefined || c.ggufGpuLayers === null) ? '' : c.ggufGpuLayers,
        ggufToolMode: ['auto', 'native', 'text'].includes(c.ggufToolMode) ? c.ggufToolMode : 'auto',
        terminalProfile: c.terminalProfile || terminalProfileDefault()
    };
}

// The server reports which shells actually exist on this PC; the missing ones
// stay listed but disabled so the choice is explainable rather than silent.
function populateTerminalProfiles(profiles) {
    const select = $('#settings-terminal-profile');
    if (!select || !Array.isArray(profiles)) return;
    terminalProfiles = profiles;
    select.replaceChildren(...profiles.map((profile) => {
        const option = document.createElement('option');
        option.value = profile.id;
        option.textContent = profile.label + (profile.available ? '' : uiText(' (non installé)'));
        option.disabled = !profile.available;
        return option;
    }));
    if (!profiles.length) {
        const empty = document.createElement('option');
        empty.value = ''; empty.disabled = true;
        empty.textContent = uiText('Aucun terminal détecté sur ce PC');
        select.append(empty);
    }
    const saved = state.config.terminalProfile;
    state.config.terminalProfile = profiles.some(profile => profile.id === saved && profile.available) ? saved : terminalProfileDefault();
    select.value = state.config.terminalProfile || '';
    select._customSelectRefresh?.();
}
// The list comes from the server: if it was not loaded yet (slow start, signed
// in after the page opened, transient error), fetch it again when Settings opens.
document.addEventListener('click', event => {
    if (!event.target.closest?.('#settings-btn, .settings-nav-item')) return;
    const select = document.getElementById('settings-terminal-profile');
    if (select && !select.querySelector('option[value]:not([value=""])')) loadSharedHardwareConfig();
}, true);

function applySharedHardwareConfig(config) {
    if (!config || typeof config !== 'object') return;
    const c = state.config || {};
    if ('ollamaUrl' in config) c.ollamaUrl = String(config.ollamaUrl || '').trim() || 'http://127.0.0.1:11434';
    if ('ollamaModel' in config) c.ollamaModel = String(config.ollamaModel || '').trim() || 'qwen3:8b';
    if ('ggufCtx' in config) c.ggufCtx = clampGgufCtx(config.ggufCtx || 16384);
    if ('ggufVariant' in config) c.ggufVariant = String(config.ggufVariant || '').trim().toLowerCase();
    if ('ggufGpuLayers' in config) {
        const raw = config.ggufGpuLayers;
        c.ggufGpuLayers = (raw === '' || raw === undefined || raw === null) ? '' : (parseInt(raw, 10) || 0);
    }
    if ('ggufToolMode' in config) c.ggufToolMode = ['auto', 'native', 'text'].includes(config.ggufToolMode) ? config.ggufToolMode : 'auto';
    if ('terminalProfile' in config) c.terminalProfile = String(config.terminalProfile || terminalProfileDefault());
}

async function syncSharedHardwareConfig() {
    try {
        await fetch('/api/config', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ config: sharedHardwareConfigPayload() })
        });
    } catch { /* unavailable: the previous state is kept */ }
}

async function loadSharedHardwareConfig() {
    try {
        const res = await fetch('/api/config');
        if (!res.ok) return;
        const data = await res.json();
        if (data) {
            defaultTerminalProfile = data.defaultTerminalProfile || '';
            populateTerminalProfiles(data.terminalProfiles);
        }
        if (data && data.configured && data.config) {
            applySharedHardwareConfig(data.config);
            populateTerminalProfiles(data.terminalProfiles);
            saveState();
        } else {
            await syncSharedHardwareConfig();
        }
    } catch { /* unavailable: the previous state is kept */ }
}

// Push the current config values into the settings controls, then refresh the
// custom dropdown displays.
function populateSettingsControls() {
    const c = state.config;
    const setVal = (id, val) => {
        const el = $('#' + id);
        if (!el) return;
        el.value = (val === undefined || val === null) ? '' : String(val);
        el.dispatchEvent(new Event('change')); // refresh custom-select display
    };
    setVal('settings-lang-select', state.language || 'fr');
    setVal('gguf-variant-select', c.ggufVariant || '');
    setVal('gguf-ctx-input', clampGgufCtx(c.ggufCtx || 16384));
    setVal('gguf-ngl-select', c.ggufGpuLayers === '' ? '' : c.ggufGpuLayers);
    setVal('gguf-tools-select', c.ggufToolMode || 'auto');
    setVal('settings-theme-select', c.theme || 'system');
    setVal('settings-density-select', c.density || 'normal');
    setVal('settings-fontsize-select', c.fontSize || 'normal');
    setVal('settings-fontfamily-select', c.fontFamily || 'system');
    setVal('settings-default-reasoning-select', c.defaultReasoning || 0);
    setVal('settings-default-permission-select', ['plan', 'supervised', 'semi', 'auto'].includes(state.permissionMode) ? state.permissionMode : c.defaultPermissionMode);
    setVal('settings-channel-select', c.updateChannel || 'stable');
    const folder = $('#settings-default-folder'); if (folder) folder.value = c.defaultProjectFolder || '';
    const reopen = $('#settings-reopen-toggle'); if (reopen) reopen.checked = c.resumeSession !== false;
    const autoUp = $('#settings-autoupdate-toggle'); if (autoUp) autoUp.checked = c.autoCheckUpdates !== false;
}

$('#settings-btn').addEventListener('click', () => {
    if (typeof loadGgufModels === 'function') loadGgufModels();
    loadCompatProviders();
    loadChatgptAccount();
    loadAccountSubscriptions();
    initSettingsCustomSelects();
    populateSettingsControls();
    // Refresh the API-key "Enregistrée ····1234" badges from the server every
    // time the panel opens, so they persist across restarts (the keys are stored
    // server-side; the badge state isn't in localStorage).
    if (typeof refreshSecureSettings === 'function') refreshSecureSettings();
    loadMcpSettings();
    setSettingsSection('general');
    $('#settings-modal').classList.add('active');
});
$('#close-modal').addEventListener('click', () => $('#settings-modal').classList.remove('active'));
$('#cancel-btn').addEventListener('click', () => $('#settings-modal').classList.remove('active'));
$('#settings-modal').addEventListener('click', e => { if (e.target.id === 'settings-modal') $('#settings-modal').classList.remove('active'); });

const API_KEY_FIELDS = ['openai', 'anthropic', 'google', 'grok', 'mistral', 'moonshot'];
// ----- OpenAI-compatible providers (DeepSeek, OpenRouter, LM Studio…) -----
// Served by zaalis itself: the server keeps the keys encrypted and the Rust
// core calls each provider directly from this PC.
window.compatProviders = [];
async function loadCompatProviders() {
    fetch('/api/cloud-models').then(response => response.json()).then(({ catalogs }) => {
        if (!catalogs) return;
        Object.assign(SUBMODELS, catalogs);
        if (catalogs[modelSelect.value]) {
            updateSubmodelDropdown();
            window.ZaalisWorkspace?.refreshCapabilities(true);
        }
        window.refreshAgentCatalog?.();
    }).catch(() => {});
    await refreshCompatProviders();
}
// The subscriptions run by an official program (Claude Code, Antigravity) are
// checked in the background: ask again until their state is known, then from
// time to time when the window comes back.
let compatRetry = null, compatTries = 0, compatReadAt = 0;
async function refreshCompatProviders() {
    clearTimeout(compatRetry);
    let checking = true;
    try {
        const response = await fetch('/api/compat/providers', { signal: AbortSignal.timeout(10000) });
        if (response.status === 401) return;
        if (response.ok) {
            const data = await response.json();
            checking = !!data.checking;
            compatReadAt = Date.now();
            applyCompatProviders(data.providers || []);
        }
    } catch { /* the server is busy: asked again below */ }
    if (!checking) { compatTries = 0; return; }
    compatTries += 1;
    if (compatTries <= 40) compatRetry = setTimeout(refreshCompatProviders, compatTries < 10 ? 1500 : 5000);
}
function applyCompatProviders(providers) {
    // Same answer: leave the lists, and the fields being typed in, alone.
    if (JSON.stringify(providers) === JSON.stringify(window.compatProviders)) return;
    window.compatProviders = providers;
    renderCompatModelOptions();
    window.refreshAgentCatalog?.();
    // A refresh behind the scenes must not empty a key being typed.
    const fields = $('#compat-key-fields');
    const typed = [...(fields?.querySelectorAll('input,textarea') || [])].filter(field => field.id && field.value).map(field => [field.id, field.value]);
    const focused = fields?.contains(document.activeElement) ? document.activeElement.id : '';
    renderCompatKeyFields();
    for (const [id, value] of typed) { const field = document.getElementById(id); if (field && !field.value) field.value = value; }
    if (focused) document.getElementById(focused)?.focus();
}
window.addEventListener('focus', () => {
    if (!compatReadAt || Date.now() - compatReadAt < 60000) return;
    compatTries = 0;
    refreshCompatProviders();
});
// Only configured providers appear in the model list; the others stay one
// click away in Settings, so the list remains short and readable.
function renderCompatModelOptions() {
    const group = $('#compat-model-group');
    const subscriptions = $('#subscription-model-group');
    if (!group || !subscriptions) return;
    const select = $('#ai-model');
    for (const id of ['chatgpt', 'claude-code']) {
        const provider = window.compatProviders.find(item => item.id === id);
        const account = JSON.stringify([provider?.configured, provider?.claudeCode?.account, provider?.claudeCode?.version, provider?.connectedAt]);
        if (group.dataset[id.replace('-', '')] === account) continue;
        group.dataset[id.replace('-', '')] = account;
        compatExpiry.delete(id);
        compatLiveModels.delete(id);
        compatModelFetches.delete(id);
        if (provider?.configured) fetchCompatModels(id);
    }
    const wanted = state.config.aiModel;
    const add = group.querySelector('option[data-action="add"]');
    group.querySelectorAll('option[value^="compat:"]').forEach(option => option.remove());
    subscriptions.querySelectorAll('option[value^="compat:"]').forEach(option => option.remove());
    // The subscription in use stays in the list while its program is checked, or
    // when it needs a new sign-in: another provider never takes its place silently.
    const listed = provider => provider.configured
        || (`compat:${provider.id}` === wanted && (provider.claudeCode?.enabled || provider.antigravity?.enabled));
    window.compatProviders.filter(listed).forEach(provider => {
        const option = document.createElement('option');
        option.value = `compat:${provider.id}`;
        const cli = provider.claudeCode || provider.antigravity;
        option.textContent = provider.configured ? provider.label
            : `${provider.label} · ${cli?.checking ? uiText('vérification…') : uiText('à reconnecter')}`;
        option.title = `${provider.label} — ${provider.baseUrl}`;
        if (provider.oauth || provider.subscription) subscriptions.insertBefore(option, subscriptions.querySelector('option[data-action="subscription"]'));
        else group.insertBefore(option, add);
    });
    if (String(wanted || '').startsWith('compat:') && select.value !== wanted
        && Array.from(select.options).some(option => option.value === wanted)) {
        select.value = wanted;
        applyModelChoice({ model: wanted, submodel: state.config.aiSubmodel || '' });
        window.ZaalisWorkspace?.refreshCapabilities(true);
    }
}
function compatHost(url) {
    try { return new URL(url).host; } catch { return ''; }
}
function renderCompatKeyFields() {
    const target = $('#compat-key-fields');
    if (!target) return;
    const en = state.language === 'en';
    target.replaceChildren();
    // Vertex AI (beta) is a subscription-type account: it has its own block in
    // the « Compatibles abonnement » section, emptied again outside the beta channel.
    const vertexTarget = $('#vertex-subscription');
    if (vertexTarget) vertexTarget.replaceChildren();
    // Same for the Claude subscription (beta): the card is built by claude-code.js.
    const claudeTarget = $('#claude-code-subscription');
    if (claudeTarget) claudeTarget.replaceChildren();
    const antigravityTarget = $('#antigravity-subscription');
    antigravityTarget?.replaceChildren();
    window.compatProviders.forEach(provider => {
        // Signed in with an account, not a key: it has its own block above.
        if (provider.oauth) return;
        if (provider.vertex) { vertexTarget?.appendChild(vertexSettingsRow(provider)); return; }
        if (provider.claudeCode) { if (claudeTarget && window.ZaalisClaudeCode) claudeTarget.appendChild(window.ZaalisClaudeCode.row(provider)); return; }
        if (provider.antigravity) { if (antigravityTarget && window.ZaalisAntigravity) antigravityTarget.appendChild(window.ZaalisAntigravity.row(provider)); return; }
        const row = document.createElement('div');
        row.className = 'form-group';
        row.dataset.compatProvider = provider.id;
        row.dataset.search = `${provider.label} ${provider.id} ${provider.baseUrl}`.toLowerCase();
        const head = document.createElement('div');
        head.className = 'key-label-row';
        const label = document.createElement('label');
        label.htmlFor = `compat-key-${provider.id}`;
        label.textContent = provider.label;
        const host = document.createElement('span');
        host.className = 'compat-host';
        host.textContent = compatHost(provider.baseUrl);
        label.appendChild(host);
        const status = document.createElement('span');
        status.className = 'key-status';
        if (provider.key.set || provider.configured) {
            status.classList.add('set');
            status.textContent = provider.key.set ? (en ? 'Saved' : uiText('Enregistrée')) : (en ? 'Active' : uiText('Activé'));
            if (provider.key.last4) {
                const last4 = document.createElement('span');
                last4.className = 'key-last4';
                last4.textContent = ` ····${provider.key.last4}`;
                status.appendChild(last4);
            }
            const clear = document.createElement('button');
            clear.type = 'button';
            clear.className = 'compat-clear';
            clear.textContent = en ? 'Remove' : 'Retirer';
            clear.addEventListener('click', () => removeCompatProvider(provider));
            status.appendChild(clear);
        }
        head.append(label, status);
        const input = document.createElement('input');
        input.type = 'password';
        input.id = `compat-key-${provider.id}`;
        input.dataset.compatKey = provider.id;
        input.autocomplete = 'new-password';
        input.spellcheck = false;
        input.placeholder = provider.key.set ? '••••••••••••'
            : provider.keyless ? (en ? 'API key (optional)' : uiText('Clé API (facultative)')) : (en ? 'API key' : uiText('Clé API'));
        row.append(head, input);
        if (provider.editableUrl) {
            const url = document.createElement('input');
            url.type = 'url';
            url.className = 'compat-url';
            url.dataset.compatUrl = provider.id;
            url.spellcheck = false;
            url.value = provider.configured || provider.baseUrl !== provider.defaultUrl ? provider.baseUrl : '';
            url.placeholder = provider.defaultUrl || 'https://exemple.com/v1';
            url.setAttribute('aria-label', `${provider.label} — URL`);
            row.appendChild(url);
        }
        target.appendChild(row);
    });
    filterCompatKeyFields();
}
// Vertex AI (beta channel): Google Cloud credentials instead of a key, plus
// the project and region. The JSON is never sent back by the server.
function vertexSettingsRow(provider) {
    const en = state.language === 'en';
    const info = provider.vertex || {};
    const row = document.createElement('div');
    // Same card as the other subscriptions (Grok, MiniMax).
    row.className = 'chatgpt-sub account-sub-card vertex-settings';
    row.dataset.compatProvider = provider.id;
    row.dataset.search = `${provider.label} vertex google gemini cloud beta`.toLowerCase();
    const head = document.createElement('div');
    head.className = 'key-label-row';
    const label = document.createElement('label');
    label.htmlFor = 'compat-key-vertex';
    label.textContent = 'Google Vertex AI';
    const badge = document.createElement('span');
    badge.className = 'beta-badge';
    badge.textContent = en ? 'Beta' : 'Bêta';
    label.appendChild(badge);
    const status = document.createElement('span');
    status.className = 'key-status';
    if (provider.configured) {
        status.classList.add('set');
        status.textContent = (en ? 'Active · ' : 'Activé · ') + (info.resolvedProject || '');
    } else if (provider.key.set || info.useAdc) {
        status.textContent = en ? 'Project missing' : 'Projet manquant';
    }
    if (provider.key.set || info.useAdc) {
        const clear = document.createElement('button');
        clear.type = 'button'; clear.className = 'compat-clear';
        clear.textContent = en ? 'Remove' : 'Retirer';
        clear.addEventListener('click', async () => {
            try {
                const response = await fetch('/api/compat/keys', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ keys: { vertex: null }, vertex: { project: '', location: 'global', useAdc: false } }) });
                const data = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(data.error || 'vertex');
                window.compatProviders = data.providers || [];
                renderCompatModelOptions(); renderCompatKeyFields();
            } catch (error) { window.ZaalisErrorLog?.report({ source: 'vertex-ai', code: 'remove_failed', title: uiText('Action impossible'), message: error.message }); }
        });
        status.appendChild(clear);
    }
    head.append(label, status);
    const hint = document.createElement('p');
    hint.className = 'vertex-hint';
    hint.textContent = en
        ? 'Billed to your Google Cloud project (not a Google AI Pro/Ultra plan). Paste a service account key (JSON) or use this PC’s gcloud credentials.'
        : 'Facturé sur votre projet Google Cloud (pas un forfait Google AI Pro/Ultra). Collez une clé de compte de service (JSON) ou utilisez les identifiants gcloud de ce PC.';
    const key = document.createElement('textarea');
    key.id = 'compat-key-vertex';
    key.className = 'vertex-key';
    key.dataset.compatKey = 'vertex';
    key.rows = 3; key.spellcheck = false; key.autocomplete = 'off';
    key.placeholder = provider.key.set
        ? (en ? `Credentials saved (${info.credentialType || 'JSON'}) — paste new ones to replace them` : `Identifiants enregistrés (${info.credentialType || 'JSON'}) — collez-en de nouveaux pour les remplacer`)
        : '{ "type": "service_account", "project_id": "…", … }';
    const grid = document.createElement('div');
    grid.className = 'vertex-grid';
    const project = Object.assign(document.createElement('input'), { type: 'text', id: 'vertex-project', spellcheck: false,
        value: info.project || '', placeholder: info.resolvedProject || (en ? 'Project ID (read from the key if empty)' : 'ID du projet (lu dans la clé si vide)') });
    project.setAttribute('aria-label', en ? 'Google Cloud project ID' : 'ID du projet Google Cloud');
    const location = Object.assign(document.createElement('input'), { type: 'text', id: 'vertex-location', spellcheck: false,
        value: info.location || 'global', placeholder: 'global' });
    location.setAttribute('aria-label', en ? 'Region' : 'Région');
    grid.append(project, location);
    const adc = document.createElement('label');
    adc.className = 'vertex-adc';
    const adcBox = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'vertex-adc', checked: !!info.useAdc, disabled: !info.adcAvailable && !info.useAdc });
    adc.append(adcBox, document.createTextNode(info.adcAvailable
        ? (en ? ' Use this PC’s gcloud credentials (ADC)' : ' Utiliser les identifiants gcloud de ce PC (ADC)')
        : (en ? ' gcloud credentials not found (run “gcloud auth application-default login”)' : ' Identifiants gcloud introuvables (lancez « gcloud auth application-default login »)')));
    row.append(head, hint, key, grid, adc);
    // Remember the saved values to send only real changes.
    row.dataset.saved = JSON.stringify({ project: info.project || '', location: info.location || 'global', useAdc: !!info.useAdc });
    return row;
}
function vertexSettingsChange() {
    const row = $('#vertex-subscription .vertex-settings');
    if (!row) return null;
    const next = { project: $('#vertex-project').value.trim(), location: $('#vertex-location').value.trim() || 'global', useAdc: $('#vertex-adc').checked };
    return JSON.stringify(next) === row.dataset.saved ? null : next;
}
function filterCompatKeyFields() {
    const query = ($('#compat-filter')?.value || '').trim().toLowerCase();
    let visible = 0;
    $$('#compat-key-fields [data-compat-provider]').forEach(row => {
        const show = !query || row.dataset.search.includes(query);
        row.hidden = !show;
        if (show) visible++;
    });
    let empty = $('#compat-key-fields .compat-empty');
    if (!visible && !empty) {
        empty = document.createElement('div');
        empty.className = 'compat-empty';
        empty.textContent = state.language === 'en' ? 'No provider matches.' : 'Aucun fournisseur ne correspond.';
        $('#compat-key-fields')?.appendChild(empty);
    } else if (visible && empty) empty.remove();
}
$('#compat-filter')?.addEventListener('input', filterCompatKeyFields);
async function removeCompatProvider(provider) {
    try {
        const response = await fetch('/api/compat/keys', {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ keys: { [provider.id]: null }, baseUrls: provider.editableUrl ? { [provider.id]: null } : {} })
        });
        if (!response.ok) return;
        window.compatProviders = (await response.json()).providers || [];
        renderCompatModelOptions();
        renderCompatKeyFields();
    } catch { /* unavailable: the previous state is kept */ }
}
async function saveCompatSettings() {
    const keys = {};
    const baseUrls = {};
    $$('#compat-key-fields [data-compat-key], #vertex-subscription [data-compat-key]').forEach(input => {
        if (input.value.trim()) keys[input.dataset.compatKey] = input.value.trim();
    });
    const vertex = vertexSettingsChange();
    $$('#compat-key-fields input[data-compat-url]').forEach(input => {
        const provider = window.compatProviders.find(p => p.id === input.dataset.compatUrl);
        const value = input.value.trim();
        const current = provider && (provider.configured || provider.baseUrl !== provider.defaultUrl) ? provider.baseUrl : '';
        // A keyless local server (LM Studio) is enabled by saving its URL.
        if (value !== current || (value && provider && !provider.configured)) baseUrls[input.dataset.compatUrl] = value || null;
    });
    if (!Object.keys(keys).length && !Object.keys(baseUrls).length && !vertex) return;
    const response = await fetch('/api/compat/keys', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(vertex ? { keys, baseUrls, vertex } : { keys, baseUrls })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'compat');
    window.compatProviders = data.providers || [];
    renderCompatModelOptions();
    renderCompatKeyFields();
}
function openCompatSettings() {
    $('#settings-btn')?.click();
    setSettingsSection('api');
    requestAnimationFrame(() => {
        $('#compat-settings-title')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
        $('#compat-filter')?.focus({ preventScroll: true });
    });
}
function openSubscriptionSettings() {
    $('#settings-btn')?.click();
    setSettingsSection('api');
    requestAnimationFrame(() => $('#account-subscriptions-title')?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
}
$('#ai-model')?.addEventListener('custom-select-action', event => {
    if (event.detail === 'add') openCompatSettings();
    if (event.detail === 'subscription') openSubscriptionSettings();
});

// ----- ChatGPT subscription (Plus / Pro) -----
// The user types a code on OpenAI's site; the server holds the session and
// the interface only polls until the code is confirmed.
const chatgptSub = { flow: null, timer: null };
function chatgptSubText(fr, en) { return state.language === 'en' ? en : fr; }
function renderChatgptAccount(account) {
    const status = $('#chatgpt-sub-status');
    if (!status) return;
    const connected = !!(account && account.connected);
    const details = connected ? [account.email, account.plan && account.plan.toUpperCase()].filter(Boolean).join(' · ') : '';
    status.textContent = connected
        ? chatgptSubText(uiText('Abonnement ChatGPT actif'), 'ChatGPT subscription active') + (details ? ` — ${details}` : '')
        : chatgptSubText(uiText('Non connecté'), 'Not connected');
    status.classList.toggle('connected', connected);
    $('#chatgpt-sub-connect').hidden = (connected && account.transport === 'public') || !!chatgptSub.flow;
    $('#chatgpt-sub-connect').textContent = connected ? chatgptSubText('Reconnecter avec ChatGPT', 'Reconnect with ChatGPT') : 'Continue with ChatGPT';
    $('#chatgpt-sub-disconnect').hidden = !connected;
}
function showChatgptError(message) {
    const box = $('#chatgpt-sub-error');
    if (!box) return;
    box.textContent = message || '';
    box.hidden = !message;
}
function stopChatgptFlow() {
    clearTimeout(chatgptSub.timer);
    const pending = chatgptSub.flow;
    chatgptSub.flow = null;
    chatgptSub.timer = null;
    if (pending?.modern) fetch('/api/chatgpt/sign-in', { method: 'DELETE' }).catch(() => {});
    const panel = $('#chatgpt-sub-flow');
    if (panel) panel.hidden = true;
}
async function loadChatgptAccount() {
    if (chatgptSub.flow) return;
    try {
        const response = await fetch('/api/chatgpt/status');
        if (response.ok) renderChatgptAccount(await response.json());
    } catch { /* unavailable: the previous state is kept */ }
}
function applyChatgptProviders(data) {
    renderChatgptAccount(data.account);
    if (!Array.isArray(data.providers)) return;
    window.compatProviders = data.providers;
    renderCompatModelOptions();
    renderCompatKeyFields();
}
async function pollChatgptFlow() {
    const flow = chatgptSub.flow;
    if (!flow) return;
    let data = null;
    try {
        const response = await fetch(flow.modern ? '/api/chatgpt/sign-in/status' : '/api/chatgpt/device-poll', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ flowId: flow.flowId })
        });
        data = await response.json().catch(() => null);
    } catch { /* unavailable: the previous state is kept */ }
    if (chatgptSub.flow !== flow) return;
    if (data && data.status === 'connected') {
        stopChatgptFlow();
        applyChatgptProviders(data);
        showToast('ChatGPT', chatgptSubText(uiText('Abonnement connecté. Le fournisseur « ChatGPT (abonnement) » est disponible dans la liste des modèles.'), 'Subscription connected. “ChatGPT (abonnement)” is now in the model list.'));
        return;
    }
    if (data && (data.status === 'expired' || data.status === 'error') || Date.now() > flow.expiresAt) {
        stopChatgptFlow();
        renderChatgptAccount({ connected: false });
        showChatgptError((data && data.error) || chatgptSubText(uiText('Le code a expiré. Relancez la connexion.'), 'The code expired. Start again.'));
        return;
    }
    // Still waiting (or the server was briefly unreachable): ask again.
    chatgptSub.timer = setTimeout(pollChatgptFlow, flow.interval * 1000);
}
async function startChatgptFlow() {
    const button = $('#chatgpt-sub-connect');
    showChatgptError('');
    button.disabled = true;
    try {
        const response = await fetch('/api/chatgpt/sign-in', { method: 'POST' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || chatgptSubText(uiText('Connexion impossible.'), 'Sign-in failed.'));
        chatgptSub.flow = { ...data, modern: true };
        $('#chatgpt-sub-code').textContent = '';
        $('#chatgpt-sub-code').hidden = true;
        $('#chatgpt-sub-copy').hidden = true;
        $('#chatgpt-sub-flow').hidden = false;
        button.hidden = true;
        chatgptSub.timer = setTimeout(pollChatgptFlow, data.interval * 1000);
    } catch (error) {
        showChatgptError(error.message);
    } finally {
        button.disabled = false;
    }
}
$('#chatgpt-sub-connect')?.addEventListener('click', startChatgptFlow);
$('#chatgpt-sub-cancel')?.addEventListener('click', () => { stopChatgptFlow(); loadChatgptAccount(); });
$('#chatgpt-sub-open')?.addEventListener('click', async () => {
    const url = chatgptSub.flow?.verificationUrl;
    if (!url) return;
    // The default browser is where the user is already signed in to ChatGPT.
    try {
        const response = await fetch(`/api/browser-open?external=1&url=${encodeURIComponent(url)}`);
        if (!response.ok) throw new Error('browser-open');
    } catch {
        window.open(url, '_blank', 'noopener,noreferrer');
    }
});
$('#chatgpt-sub-copy')?.addEventListener('click', async event => {
    const code = chatgptSub.flow?.userCode;
    if (!code) return;
    try { await navigator.clipboard.writeText(code); } catch { return; }
    const button = event.currentTarget;
    const label = button.textContent;
    button.textContent = chatgptSubText(uiText('Copié'), 'Copied');
    setTimeout(() => { button.textContent = label; }, 1500);
});
$('#chatgpt-sub-disconnect')?.addEventListener('click', async () => {
    showChatgptError('');
    try {
        const response = await fetch('/api/chatgpt/session', { method: 'DELETE' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || chatgptSubText(uiText('Déconnexion impossible.'), 'Sign-out failed.'));
        applyChatgptProviders(data);
    } catch (error) {
        showChatgptError(error.message);
    }
});

// xAI and MiniMax account sessions use the same device-code interaction as
// ChatGPT, while each provider has its own server-side OAuth grant and route.
const accountSubscriptions = [
    { id: 'xai-sub', label: 'Grok / xAI', note: uiText('SuperGrok / X Premium+ · xAI peut refuser l’inférence OAuth selon le forfait.') },
    { id: 'minimax-sub', label: 'MiniMax', note: uiText('Compte MiniMax international · modèles disponibles selon votre forfait.') },
];
const accountFlows = new Map();
function accountCard(id) { return document.querySelector(`[data-account-sub="${id}"]`); }
function accountError(id, message) {
    const element = accountCard(id)?.querySelector('.chatgpt-sub-error');
    if (element) { element.textContent = message || ''; element.hidden = !message; }
}
function accountRender(id, account) {
    const card = accountCard(id);
    if (!card) return;
    const connected = !!account?.connected;
    const status = card.querySelector('.account-sub-status');
    status.textContent = connected ? chatgptSubText(uiText('Compte connecté'), 'Account connected') : chatgptSubText(uiText('Non connecté'), 'Not connected');
    status.classList.toggle('connected', connected);
    card.querySelector('[data-action="connect"]').hidden = connected || accountFlows.has(id);
    card.querySelector('[data-action="disconnect"]').hidden = !connected;
}
function accountStop(id) {
    const flow = accountFlows.get(id);
    if (flow) {
        clearTimeout(flow.timer);
        fetch(`/api/subscriptions/${id}/flows/${encodeURIComponent(flow.flowId)}`, { method: 'DELETE' }).catch(() => {});
    }
    accountFlows.delete(id);
    const card = accountCard(id);
    if (card) card.querySelector('.chatgpt-sub-flow').hidden = true;
}
function accountApply(id, data) {
    accountRender(id, data.account);
    if (Array.isArray(data.providers)) {
        window.compatProviders = data.providers;
        renderCompatModelOptions();
        renderCompatKeyFields();
    }
}
async function accountPoll(id) {
    const flow = accountFlows.get(id);
    if (!flow) return;
    let data = null;
    try {
        const response = await fetch(`/api/subscriptions/${id}/poll`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ flowId: flow.flowId }),
        });
        data = await response.json().catch(() => null);
        if (!response.ok) throw new Error(data?.error || uiText('Connexion refusée.'));
    } catch (error) {
        if (data?.status === 'error') { accountStop(id); accountError(id, error.message); accountRender(id, { connected: false }); return; }
    }
    if (accountFlows.get(id) !== flow) return;
    if (data?.status === 'connected') {
        accountStop(id);
        accountApply(id, data);
        showToast('Abonnement', chatgptSubText(uiText('Compte connecté : choisissez son modèle dans la liste.'), 'Account connected: choose its model in the list.'));
        return;
    }
    if (data?.status === 'expired' || Date.now() > flow.expiresAt) {
        accountStop(id);
        accountError(id, chatgptSubText(uiText('Le code a expiré. Relancez la connexion.'), 'The code expired. Start again.'));
        accountRender(id, { connected: false });
        return;
    }
    flow.timer = setTimeout(() => accountPoll(id), (data?.interval || flow.interval) * 1000);
}
async function accountStart(id) {
    const card = accountCard(id);
    const button = card?.querySelector('[data-action="connect"]');
    if (!button) return;
    accountError(id, '');
    button.disabled = true;
    try {
        const response = await fetch(`/api/subscriptions/${id}/start`, { method: 'POST' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || uiText('Connexion impossible.'));
        accountFlows.set(id, data);
        card.querySelector('.chatgpt-sub-code').textContent = data.userCode;
        card.querySelector('.chatgpt-sub-flow').hidden = false;
        button.hidden = true;
        data.timer = setTimeout(() => accountPoll(id), data.interval * 1000);
    } catch (error) { accountError(id, error.message); }
    finally { button.disabled = false; }
}
function renderAccountCards() {
    const target = $('#account-subscriptions');
    if (!target || target.childElementCount) return;
    for (const provider of accountSubscriptions) {
        const card = document.createElement('div');
        card.className = 'chatgpt-sub account-sub-card';
        card.dataset.accountSub = provider.id;
        card.innerHTML = uiTemplate(`<div class="settings-status-row"><strong class="account-sub-label"></strong><strong class="account-sub-status">Non connecté</strong></div>
            <p class="account-sub-note"></p>
            <div class="chatgpt-sub-actions"><button class="btn btn-primary" data-action="connect" type="button">Connecter le compte</button><button class="btn btn-ghost" data-action="disconnect" type="button" hidden>Déconnecter</button></div>
            <div class="chatgpt-sub-flow" hidden><p class="chatgpt-sub-step">Ouvrez la page du fournisseur, connectez-vous, puis validez ce code :</p><div class="chatgpt-sub-code" aria-live="polite"></div>
            <div class="chatgpt-sub-actions"><button class="btn btn-primary" data-action="open" type="button">Ouvrir la page</button><button class="btn btn-ghost" data-action="copy" type="button">Copier le code</button><button class="btn btn-ghost" data-action="cancel" type="button">Annuler</button></div>
            <p class="chatgpt-sub-wait"><span class="chatgpt-sub-spinner" aria-hidden="true"></span>En attente de validation…</p></div>
            <p class="chatgpt-sub-error" role="alert" hidden></p>`);
        card.querySelector('.account-sub-label').textContent = provider.label;
        card.querySelector('.account-sub-note').textContent = provider.note;
        card.querySelector('[data-action="connect"]').addEventListener('click', () => accountStart(provider.id));
        card.querySelector('[data-action="cancel"]').addEventListener('click', () => { accountStop(provider.id); accountRender(provider.id, { connected: false }); });
        card.querySelector('[data-action="open"]').addEventListener('click', async () => {
            const url = accountFlows.get(provider.id)?.verificationUrl;
            if (!url) return;
            try { const response = await fetch(`/api/browser-open?external=1&url=${encodeURIComponent(url)}`); if (!response.ok) throw new Error(); }
            catch { window.open(url, '_blank', 'noopener,noreferrer'); }
        });
        card.querySelector('[data-action="copy"]').addEventListener('click', async () => {
            const code = accountFlows.get(provider.id)?.userCode;
            if (code) try { await navigator.clipboard.writeText(code); } catch { /* clipboard refused: the text stays on screen */ }
        });
        card.querySelector('[data-action="disconnect"]').addEventListener('click', async () => {
            accountError(provider.id, '');
            try {
                const response = await fetch(`/api/subscriptions/${provider.id}/session`, { method: 'DELETE' });
                const data = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(data.error || uiText('Déconnexion impossible.'));
                accountApply(provider.id, data);
            } catch (error) { accountError(provider.id, error.message); }
        });
        target.appendChild(card);
    }
}
async function loadAccountSubscriptions() {
    renderAccountCards();
    for (const provider of accountSubscriptions) {
        if (accountFlows.has(provider.id)) continue;
        try {
            const response = await fetch(`/api/subscriptions/${provider.id}/status`);
            if (response.ok) accountRender(provider.id, await response.json());
        } catch { /* unavailable: the previous state is kept */ }
    }
}

