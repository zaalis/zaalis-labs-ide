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
    'settings-default-chat-select', 'settings-default-agent-select',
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
    } catch {}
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
    } catch {}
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
    setVal('settings-default-chat-select', c.aiModel || 'codex');
    setVal('settings-default-agent-select', c.defaultAgentModel || 'codex');
    setVal('settings-default-reasoning-select', c.defaultReasoning || 0);
    setVal('settings-default-permission-select', ['plan', 'supervised', 'semi', 'auto'].includes(state.permissionMode) ? state.permissionMode : c.defaultPermissionMode);
    setVal('settings-channel-select', c.updateChannel || 'stable');
    const folder = $('#settings-default-folder'); if (folder) folder.value = c.defaultProjectFolder || '';
    const reopen = $('#settings-reopen-toggle'); if (reopen) reopen.checked = !!c.reopenLastProject;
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
    try {
        const response = await fetch('/api/compat/providers');
        if (!response.ok) return;
        window.compatProviders = (await response.json()).providers || [];
    } catch { return; }
    renderCompatModelOptions();
    window.refreshAgentCatalog?.();
    renderCompatKeyFields();
}
// Only configured providers appear in the model list; the others stay one
// click away in Settings, so the list remains short and readable.
function renderCompatModelOptions() {
    const group = $('#compat-model-group');
    const subscriptions = $('#subscription-model-group');
    if (!group || !subscriptions) return;
    const select = $('#ai-model');
    const wanted = state.config.aiModel;
    const add = group.querySelector('option[data-action="add"]');
    group.querySelectorAll('option[value^="compat:"]').forEach(option => option.remove());
    subscriptions.querySelectorAll('option[value^="compat:"]').forEach(option => option.remove());
    window.compatProviders.filter(provider => provider.configured).forEach(provider => {
        const option = document.createElement('option');
        option.value = `compat:${provider.id}`;
        option.textContent = provider.label;
        option.title = `${provider.label} — ${provider.baseUrl}`;
        if (provider.oauth || provider.subscription) subscriptions.insertBefore(option, subscriptions.querySelector('option[data-action="subscription"]'));
        else group.insertBefore(option, add);
    });
    if (String(wanted || '').startsWith('compat:') && select.value !== wanted
        && Array.from(select.options).some(option => option.value === wanted)) {
        const submodel = state.config.aiSubmodel;
        select.value = wanted;
        updateSubmodelDropdown();
        if (submodel && Array.from(submodelSelect.options).some(option => option.value === submodel)) submodelSelect.value = submodel;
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
    window.compatProviders.forEach(provider => {
        // Signed in with an account, not a key: it has its own block above.
        if (provider.oauth) return;
        if (provider.vertex) { vertexTarget?.appendChild(vertexSettingsRow(provider)); return; }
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
    } catch {}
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
    } catch {}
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
    } catch {}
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
            if (code) try { await navigator.clipboard.writeText(code); } catch {}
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
        } catch {}
    }
}

// ----- Opale (notes application) -----
// The server detects a running or installed Opale; one click stores the
// user's consent and the agent gets the vault tools on its next run.
function opaleText(fr, en) { return state.language === 'en' ? en : fr; }
function renderOpale(status) {
    const label = $('#opale-status');
    if (!label) return;
    const vault = status && status.vault && status.vault.name ? ` — ${opaleText('coffre', 'vault')} « ${status.vault.name} »` : '';
    let text;
    if (!status) text = opaleText(uiText('État inconnu'), 'Unknown');
    else if (!status.detected) text = opaleText('Opale introuvable sur ce PC', 'Opale not found on this PC');
    else if (!status.connected) text = opaleText(uiText('Lien coupé'), 'Link switched off') + (status.running ? vault : '');
    else if (status.running) text = opaleText(uiText('Relié'), 'Linked') + vault;
    else text = opaleText(uiText('Relié — Opale est fermé'), 'Linked — Opale is closed');
    label.textContent = text;
    label.classList.toggle('connected', !!(status && status.connected && status.running));
    const connect = $('#opale-connect');
    connect.hidden = !status || !status.detected || status.connected;
    $('#opale-open').hidden = !(status && status.detected);
    $('#opale-open').textContent = status && status.running ? opaleText(uiText('Ouvrir Opale'), 'Open Opale') : opaleText('Lancer Opale', 'Start Opale');
    $('#opale-disconnect').hidden = !(status && status.detected && status.connected);
}
function showOpaleError(message) {
    const box = $('#opale-error');
    if (!box) return;
    box.textContent = message || '';
    box.hidden = !message;
}
async function opaleRequest(method, route) {
    const response = await fetch(route, { method });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || opaleText(uiText('Opale ne répond pas.'), 'Opale is not responding.'));
    return data;
}
async function loadOpaleStatus() {
    try { const status = await opaleRequest('GET', '/api/opale/status'); renderOpale(status); return status; }
    catch { renderOpale(null); return null; }
}
async function connectOpale(button) {
    showOpaleError('');
    if (button) button.disabled = true;
    try {
        const status = await opaleRequest('POST', '/api/opale/connect');
        renderOpale(status);
        const vault = status.vault && status.vault.name ? ` « ${status.vault.name} »` : '';
        showToast('Opale', opaleText(`Coffre${vault} relié. L’assistant peut travailler dans vos notes.`, `Vault${vault} linked. The assistant can work in your notes.`), { icon: '✓' });
        return true;
    } catch (error) {
        showOpaleError(error.message);
        if (!$('#settings-modal')?.classList.contains('active')) showToast('Opale', error.message, { icon: '!' });
        return false;
    } finally {
        if (button) button.disabled = false;
    }
}
$('#opale-connect')?.addEventListener('click', event => connectOpale(event.currentTarget));
$('#opale-disconnect')?.addEventListener('click', async () => {
    showOpaleError('');
    try { renderOpale(await opaleRequest('DELETE', '/api/opale/connect')); }
    catch (error) { showOpaleError(error.message); }
});
$('#opale-open')?.addEventListener('click', async () => {
    showOpaleError('');
    try { renderOpale(await opaleRequest('POST', '/api/opale/open')); }
    catch (error) { showOpaleError(error.message); }
});

// ----- Blender: built-in MCP connection, with a guided install -------------
let blenderStatus = null;
let blenderInstallPoll = null;
let blenderStarting = false;   // "Ouvrir Blender" was clicked and Blender is on its way up
function showBlenderError(message, box = $('#blender-error')) {
    if (!box) return;
    box.textContent = message || '';
    box.hidden = !message;
}
function renderBlender(status) {
    blenderStatus = status;
    const label = $('#blender-status');
    if (!label) return;
    const state = status ? status.state : '';
    const name = status && status.version ? `Blender ${status.version}` : 'Blender';
    const needsAddon = status && status.addon && !status.addon.installed;
    const en = window.document.documentElement.lang === 'en';
    label.textContent = !status ? uiText('État de Blender indisponible')
        : state === 'missing' ? uiText('Blender n’est pas installé sur ce PC')
        : state === 'unsupported' ? (en ? `${name} detected. Version ${status.minVersion} or later is required.` : `${name} détecté — la version ${status.minVersion} ou plus récente est requise`)
        : state === 'install' ? (en ? `${name} detected. ${needsAddon ? 'Install' : 'Enable'} the MCP add-on.` : `${name} détecté — add-on MCP à ${needsAddon ? 'installer' : 'activer'}`)
        : !status.connected ? `${name} ${uiText('est prêt — non activé')}`
        : status.reachable ? (en ? `Enabled — ${name} is running and responding` : `Activé — ${name} est ouvert et répond`)
        : blenderStarting ? uiText('Activé — Blender démarre…')
        : status.running ? (en ? `Enabled — Blender is running but the add-on is unresponsive (port ${status.port})` : `Activé — Blender est ouvert mais son add-on ne répond pas (port ${status.port})`)
        : uiText('Activé — Blender est fermé');
    const ready = state === 'ready';
    $('#blender-install').hidden = state !== 'install';
    $('#blender-connect').hidden = !(ready && !status.connected);
    $('#blender-disconnect').hidden = !(ready && status.connected);
    $('#blender-open').hidden = !(ready && !status.running && !status.reachable) || blenderStarting;
    renderReadOnly('blender', status);
    renderBlenderInstall();
}
async function blenderRequest(method, route, body) {
    const response = await fetch(route, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || uiText('Blender ne répond pas.'));
    return data;
}
async function loadBlenderStatus() {
    try { const status = await blenderRequest('GET', '/api/blender/status'); renderBlender(status); return status; }
    catch { renderBlender(null); return null; }
}
// The install window: two checks the user can act on, what will change in
// Blender, and an explicit yes. Nothing is installed without all three.
function renderBlenderInstall() {
    const modal = $('#blender-install-modal');
    if (!modal || !modal.classList.contains('active')) return;
    const status = blenderStatus;
    const setCheck = (id, state, text) => { const item = $('#' + id); item.dataset.state = state; item.querySelector('.blender-check-text').textContent = text; };
    const en = state.language === 'en';
    const found = !!(status && status.found);
    const supported = found && status.state !== 'unsupported';
    setCheck('blender-check-version', !status ? 'pending' : supported ? 'ok' : 'error',
        !status ? uiText('Recherche de Blender…')
            : !found ? uiText('Blender est introuvable sur ce PC.')
            : supported ? (en ? `Blender ${status.version} detected (requires ${status.minVersion} or later).` : `Blender ${status.version} détecté (version ${status.minVersion} ou plus récente requise).`)
            : (en ? `Blender ${status.version} is too old. Version ${status.minVersion} or later is required.` : `Blender ${status.version} est trop ancien : la version ${status.minVersion} ou plus récente est requise.`));
    const closed = supported && !status.running;
    setCheck('blender-check-closed', !supported ? 'pending' : closed ? 'ok' : 'error',
        !supported || closed ? uiText('Blender est fermé.') : uiText('Blender est ouvert : fermez-le pour continuer (il écraserait ces réglages en quittant).'));
    const present = !!(status && status.addon && status.addon.installed);
    $('#blender-step-addon').textContent = present
        ? (state.language === 'en'
            ? `Configure the Zaalis Blender bridge (installed: ${status.addon.version}, bundled: ${status.addonVersion}).`
            : `Configurer le pont Blender Zaalis (installé : ${status.addon.version}, fourni : ${status.addonVersion}).`)
        : (state.language === 'en'
            ? `Install the Zaalis Blender bridge (version ${status ? status.addonVersion : ''}), included with zaalis IDE.`
            : `Installer le pont Blender Zaalis (version ${status ? status.addonVersion : ''}), fourni avec zaalis IDE.`);
    const busy = modal.dataset.busy === 'true';
    $('#blender-install-confirm').disabled = busy || !closed || !$('#blender-consent').checked || status.state !== 'install';
    $('#blender-install-confirm').textContent = busy ? uiText('Installation…') : uiText('Installer');
    $('#blender-install-cancel').disabled = busy;
    $('#blender-consent').disabled = busy;
}
function closeBlenderInstall() {
    clearInterval(blenderInstallPoll);
    blenderInstallPoll = null;
    $('#blender-install-modal').classList.remove('active');
}
function openBlenderInstall() {
    const modal = $('#blender-install-modal');
    modal.dataset.busy = 'false';
    $('#blender-consent').checked = false;
    showBlenderError('', $('#blender-install-error'));
    modal.classList.add('active');
    renderBlenderInstall();
    loadBlenderStatus();
    // Closing Blender is the one thing the user has to do: watch for it.
    clearInterval(blenderInstallPoll);
    blenderInstallPoll = setInterval(() => { if (modal.dataset.busy !== 'true') loadBlenderStatus(); }, 2500);
    $('#blender-consent').focus();
}
$('#blender-install')?.addEventListener('click', openBlenderInstall);
$('#blender-install-cancel')?.addEventListener('click', closeBlenderInstall);
$('#blender-consent')?.addEventListener('change', renderBlenderInstall);
$('#blender-install-modal')?.addEventListener('keydown', event => {
    if (event.key === 'Escape' && $('#blender-install-modal').dataset.busy !== 'true') { event.stopPropagation(); closeBlenderInstall(); }
});
$('#blender-install-confirm')?.addEventListener('click', async () => {
    const modal = $('#blender-install-modal');
    const errorBox = $('#blender-install-error');
    showBlenderError('', errorBox);
    modal.dataset.busy = 'true';
    renderBlenderInstall();
    try {
        const status = await blenderRequest('POST', '/api/blender/install', { consent: true });
        modal.dataset.busy = 'false';
        closeBlenderInstall();
        renderBlender(status);
        showBlenderError('');
        showToast('Blender', uiText('Blender MCP est installé et activé. Ouvrez Blender : l’assistant peut y travailler.'), { icon: '✓', duration: 7000 });
    } catch (error) {
        modal.dataset.busy = 'false';
        showBlenderError(error.message, errorBox);
        await loadBlenderStatus();
    }
});
$('#blender-connect')?.addEventListener('click', async () => {
    showBlenderError('');
    try { renderBlender(await blenderRequest('POST', '/api/blender/connect')); }
    catch (error) { showBlenderError(error.message); loadBlenderStatus(); }
});
$('#blender-disconnect')?.addEventListener('click', async () => {
    showBlenderError('');
    try { renderBlender(await blenderRequest('DELETE', '/api/blender/connect')); }
    catch (error) { showBlenderError(error.message); }
});
$('#blender-open')?.addEventListener('click', async event => {
    showBlenderError('');
    const button = event.currentTarget;
    button.disabled = true;
    try {
        await blenderRequest('POST', '/api/blender/open');
        // Blender takes a few seconds to start and its add-on a moment more.
        blenderStarting = true;
        for (let attempt = 0; attempt < 20; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 1500));
            const status = await loadBlenderStatus();
            if (status && status.reachable) break;
        }
    } catch (error) { showBlenderError(error.message); }
    finally { blenderStarting = false; button.disabled = false; renderBlender(blenderStatus); }
});

// ----- Houdini and Maya: same settings block and install window as Blender ----
function renderReadOnly(app, status) {
    const row = $(`#${app}-readonly-row`);
    if (!row) return;
    row.hidden = !(status && status.state === 'ready' && status.connected);
    $(`#${app}-readonly`).checked = !!(status && status.readOnly);
}
const DCC_APPS = { houdini: 'Houdini', maya: 'Maya' };
const dccStatus = {};
let dccInstalling = '';        // application shown by the install window
let dccInstallPoll = null;
async function dccRequest(method, route, body) {
    const response = await fetch(route, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || (state.language === 'en' ? 'The application is not responding.' : 'Le logiciel ne répond pas.'));
    return data;
}
function renderDcc(app, status) {
    dccStatus[app] = status;
    const label = $(`#${app}-status`);
    if (!label) return;
    const en = state.language === 'en';
    const name = status && status.version ? `${DCC_APPS[app]} ${status.version}` : DCC_APPS[app];
    const phase = status ? status.state : '';
    label.textContent = !status ? (en ? `${name} status unavailable` : `État de ${name} indisponible`)
        : phase === 'missing' ? (en ? `${name} is not installed on this PC` : `${name} n’est pas installé sur ce PC`)
        : phase === 'install' ? (en ? `${name} detected. ${status.installed ? 'Update' : 'Install'} the MCP bridge.` : `${name} détecté — pont MCP à ${status.installed ? 'mettre à jour' : 'installer'}`)
        : !status.connected ? (en ? `${name} is ready — not enabled` : `${name} est prêt — non activé`)
        : status.reachable ? (en ? `Enabled — ${name} is responding (port ${status.port})` : `Activé — ${name} est ouvert et répond (port ${status.port})`)
        : status.running ? (en ? `Enabled — restart ${DCC_APPS[app]} to load the bridge` : `Activé — redémarrez ${DCC_APPS[app]} pour charger le pont`)
        : (en ? `Enabled — ${DCC_APPS[app]} is closed` : `Activé — ${DCC_APPS[app]} est fermé`);
    const ready = phase === 'ready';
    $(`#${app}-install`).hidden = phase !== 'install';
    $(`#${app}-connect`).hidden = !(ready && !status.connected);
    $(`#${app}-disconnect`).hidden = !(ready && status.connected);
    $(`#${app}-open`).hidden = !(ready && !status.running && !status.reachable);
    renderReadOnly(app, status);
    renderDccInstall();
}
async function loadDccStatus(app) {
    try { renderDcc(app, await dccRequest('GET', `/api/${app}/status`)); }
    catch { renderDcc(app, null); }
}
function renderDccInstall() {
    const modal = $('#dcc-install-modal');
    const app = dccInstalling;
    if (!modal || !app || !modal.classList.contains('active')) return;
    const en = state.language === 'en';
    const status = dccStatus[app];
    const label = DCC_APPS[app];
    const found = !!(status && status.found);
    $('#dcc-install-logo').src = `image/${app}.png`;
    $('#dcc-install-name').textContent = en ? `Install ${label} MCP` : `Installer ${label} MCP`;
    $('#dcc-install-intro').textContent = en ? `zaalis IDE will prepare ${label} so the assistant can work in it.` : `zaalis IDE va préparer ${label} pour que l’assistant puisse y travailler.`;
    const check = $('#dcc-check-version');
    check.dataset.state = !status ? 'pending' : found ? 'ok' : 'error';
    check.querySelector('.blender-check-text').textContent = !status ? (en ? `Looking for ${label}…` : `Recherche de ${label}…`)
        : !found ? (en ? `${label} could not be found on this computer.` : `${label} est introuvable sur ce PC.`)
        : (en ? `${label} detected: ${status.versions.join(', ')}.` : `${label} détecté : ${status.versions.join(', ')}.`);
    const steps = en
        ? [`Copy the Zaalis ${label} bridge, included with zaalis IDE.`, `Declare it to ${label} so that it starts with it. Restart ${label} if it is open.`, 'Give it its own local port and a new key at every start.']
        : [`Copier le pont ${label} Zaalis, fourni avec zaalis IDE.`, `Le déclarer à ${label} pour qu’il démarre avec lui. Redémarrez ${label} s’il est ouvert.`, 'Lui donner son propre port local et une nouvelle clé à chaque démarrage.'];
    if (status && status.legacy) steps.push(en
        ? 'Set aside the former houdini-mcp package (renamed, not deleted): it uses the Blender port.'
        : 'Mettre de côté l’ancien paquet houdini-mcp (renommé, pas supprimé) : il occupe le port de Blender.');
    $('#dcc-install-steps').replaceChildren(...steps.map(text => Object.assign(window.document.createElement('li'), { textContent: text })));
    const busy = modal.dataset.busy === 'true';
    $('#dcc-install-confirm').disabled = busy || !found || !$('#dcc-consent').checked || status.state !== 'install';
    $('#dcc-install-confirm').textContent = busy ? uiText('Installation…') : uiText('Installer');
    $('#dcc-install-cancel').disabled = busy;
    $('#dcc-consent').disabled = busy;
}
function closeDccInstall() {
    clearInterval(dccInstallPoll);
    dccInstallPoll = null;
    $('#dcc-install-modal').classList.remove('active');
}
function openDccInstall(app) {
    const modal = $('#dcc-install-modal');
    dccInstalling = app;
    modal.dataset.busy = 'false';
    $('#dcc-consent').checked = false;
    showBlenderError('', $('#dcc-install-error'));
    modal.classList.add('active');
    renderDccInstall();
    loadDccStatus(app);
    clearInterval(dccInstallPoll);
    dccInstallPoll = setInterval(() => { if (modal.dataset.busy !== 'true') loadDccStatus(app); }, 4000);
    $('#dcc-consent').focus();
}
$('#dcc-install-cancel')?.addEventListener('click', closeDccInstall);
$('#dcc-consent')?.addEventListener('change', renderDccInstall);
$('#dcc-install-modal')?.addEventListener('keydown', event => {
    if (event.key === 'Escape' && $('#dcc-install-modal').dataset.busy !== 'true') { event.stopPropagation(); closeDccInstall(); }
});
$('#dcc-install-confirm')?.addEventListener('click', async () => {
    const modal = $('#dcc-install-modal');
    const errorBox = $('#dcc-install-error');
    const app = dccInstalling;
    showBlenderError('', errorBox);
    modal.dataset.busy = 'true';
    renderDccInstall();
    try {
        const status = await dccRequest('POST', `/api/${app}/install`, { consent: true });
        modal.dataset.busy = 'false';
        closeDccInstall();
        renderDcc(app, status);
        showBlenderError('', $(`#${app}-error`));
        showToast(DCC_APPS[app], state.language === 'en'
            ? `${DCC_APPS[app]} MCP is installed and enabled. Open (or restart) ${DCC_APPS[app]}.`
            : `${DCC_APPS[app]} MCP est installé et activé. Ouvrez (ou redémarrez) ${DCC_APPS[app]}.`, { icon: '✓', duration: 7000 });
    } catch (error) {
        modal.dataset.busy = 'false';
        showBlenderError(error.message, errorBox);
        await loadDccStatus(app);
    }
});
for (const app of Object.keys(DCC_APPS)) {
    const act = (suffix, run) => $(`#${app}-${suffix}`)?.addEventListener('click', async () => {
        const errorBox = $(`#${app}-error`);
        showBlenderError('', errorBox);
        try { await run(); }
        catch (error) { showBlenderError(error.message, errorBox); loadDccStatus(app); }
    });
    $(`#${app}-install`)?.addEventListener('click', () => openDccInstall(app));
    act('connect', async () => renderDcc(app, await dccRequest('POST', `/api/${app}/connect`)));
    act('disconnect', async () => renderDcc(app, await dccRequest('DELETE', `/api/${app}/connect`)));
    act('open', async () => {
        await dccRequest('POST', `/api/${app}/open`);
        // These applications take a while to start: watch for the bridge.
        for (let attempt = 0; attempt < 40; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 3000));
            await loadDccStatus(app);
            if (dccStatus[app]?.reachable) break;
        }
    });
}
for (const app of ['blender', ...Object.keys(DCC_APPS)]) {
    $(`#${app}-readonly`)?.addEventListener('change', async event => {
        const errorBox = $(`#${app}-error`);
        showBlenderError('', errorBox);
        const show = status => app === 'blender' ? renderBlender(status) : renderDcc(app, status);
        try { show(await dccRequest('POST', `/api/${app}/readonly`, { readOnly: event.target.checked })); }
        catch (error) { event.target.checked = !event.target.checked; showBlenderError(error.message, errorBox); }
    });
}
const loadAllDccStatus = () => Object.keys(DCC_APPS).forEach(loadDccStatus);

function updateApiKeyInputs(status) {
    const savedLabel = (state.language === 'en') ? 'Saved' : 'Enregistrée';
    API_KEY_FIELDS.forEach(provider => {
        const input = $('#key-' + provider);
        if (!input) return;
        const info = status && status[provider];
        const set = !!(info && info.set);
        input.value = '';
        // When a key is already stored, hint that leaving the field empty keeps it.
        input.placeholder = set
            ? '••••••••••••'
            : input.dataset.defaultPlaceholder || input.placeholder;

        // Discreet green "saved" badge next to the label.
        const badge = $('#key-status-' + provider);
        if (badge) {
            badge.classList.toggle('set', set);
            badge.innerHTML = set
                ? `${savedLabel}${info.last4 ? ` <span class="key-last4">····${info.last4}</span>` : ''}`
                : '';
        }
    });
}

async function loadApiKeyStatus() {
    try {
        const res = await fetch('/api/keys');
        if (!res.ok) return;
        const data = await res.json();
        updateApiKeyInputs(data.keys || {});
    } catch {}
}

async function migrateLegacyApiKeys() {
    if (!legacyApiKeysForMigration || !Object.keys(legacyApiKeysForMigration).length) return;
    try {
        const res = await fetch('/api/keys', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ keys: legacyApiKeysForMigration })
        });
        if (res.ok) {
            legacyApiKeysForMigration = null;
            state.config.keys = { openai: '', anthropic: '', google: '', grok: '', mistral: '', moonshot: '' };
            saveState();
            const data = await res.json();
            updateApiKeyInputs(data.keys || {});
        }
    } catch {}
}

async function refreshSecureSettings() {
    await migrateLegacyApiKeys();
    await loadApiKeyStatus();
}

let personalMcpServers = [];
// Brand marks shown next to the servers we have a preset for.
const MCP_LOGOS = { blender: 'image/blender.png' };
function mcpId(value) {
    return String(value || 'mcp').toLowerCase().trim().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'mcp';
}
function mcpUniqueId(value) {
    const base = mcpId(value);
    let id = base;
    for (let n = 2; personalMcpServers.some(server => server.id === id); n++) id = base.slice(0, 76) + '-' + n;
    return id;
}
function mcpEscape(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}
function mcpLogo(server) {
    const program = String(server.command || '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
    const key = server.id === 'blender' || program === 'blender-mcp' ? 'blender' : '';
    return key ? `<img class="mcp-server-logo" src="${MCP_LOGOS[key]}" alt="" width="22" height="22">` : '';
}
// Arguments are typed on one line; quotes keep an argument with spaces whole.
function mcpSplitArgs(text) {
    const args = [];
    let current = '', quote = '', started = false;
    for (const ch of String(text || '')) {
        if (quote) { if (ch === quote) quote = ''; else current += ch; }
        else if (ch === '"' || ch === "'") { quote = ch; started = true; }
        else if (/\s/.test(ch)) { if (started || current) args.push(current); current = ''; started = false; }
        else current += ch;
    }
    if (started || current) args.push(current);
    return args;
}
function mcpJoinArgs(args) {
    return (Array.isArray(args) ? args : []).map(arg => (arg === '' || /[\s"']/.test(arg)) ? (arg.includes('"') ? `'${arg}'` : `"${arg}"`) : arg).join(' ');
}
// One NAME=value per line. A saved value is never sent back by the server: its
// name comes alone, and leaving it empty keeps what is stored.
function mcpEnvText(env) {
    return Object.entries(env || {}).map(([name, value]) => `${name}=${value}`).join('\n');
}
function mcpParseEnv(text) {
    const env = {};
    for (const line of String(text || '').split(/\r?\n/)) {
        const at = line.indexOf('=');
        const name = (at < 0 ? line : line.slice(0, at)).trim();
        if (name) env[name] = at < 0 ? '' : line.slice(at + 1).trim();
    }
    return env;
}
function mcpIsStdio(seed) {
    const declared = String(seed.transport || seed.type || '').toLowerCase();
    return declared ? declared === 'stdio' : !!seed.command && !seed.endpoint && !seed.url;
}
function newPersonalMcp(seed = {}) {
    const stdio = mcpIsStdio(seed);
    return {
        id: seed.id || mcpUniqueId(seed.name || 'mcp-' + (personalMcpServers.length + 1)),
        name: seed.name || 'Nouveau MCP',
        transport: stdio ? 'stdio' : 'http',
        endpoint: seed.endpoint || seed.url || '',
        command: typeof seed.command === 'string' ? seed.command : '',
        args: Array.isArray(seed.args) ? seed.args.map(String) : [],
        env: seed.env && typeof seed.env === 'object' && !Array.isArray(seed.env) ? Object.fromEntries(Object.entries(seed.env).map(([name, value]) => [name, String(value == null ? '' : value)])) : {},
        envConfigured: Array.isArray(seed.envConfigured) ? seed.envConfigured : [],
        enabled: seed.enabled !== false,
        token: '',
        tokenConfigured: !!seed.tokenConfigured,
        allow: Array.isArray(seed.allow) ? seed.allow : [],
        deny: Array.isArray(seed.deny) ? seed.deny : [],
        test: null
    };
}
// What is sent to the server: the settings, without the card's display state.
function mcpPayload(server) {
    const common = { id: server.id, name: server.name, enabled: server.enabled, allow: server.allow, deny: server.deny };
    return server.transport === 'stdio'
        ? { ...common, transport: 'stdio', command: server.command, args: server.args, env: server.env }
        : { ...common, transport: 'http', endpoint: server.endpoint, token: server.token };
}
function mcpShowTest(card, test) {
    const status = card.querySelector('.mcp-test-status');
    if (!status) return;
    status.dataset.state = test ? test.state : '';
    status.textContent = test ? test.text : '';
    status.title = (test && test.detail) || '';
}
async function testPersonalMcp(server, card) {
    const button = card.querySelector('.mcp-test');
    server.test = { state: 'running', text: uiText('Connexion au serveur…') };
    mcpShowTest(card, server.test);
    if (button) button.disabled = true;
    try {
        const res = await fetch('/api/mcp/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ server: mcpPayload(server) }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error(data.error || uiText('Le serveur MCP ne répond pas.'));
        const count = `${data.count} outil${data.count > 1 ? 's' : ''} disponible${data.count > 1 ? 's' : ''}`;
        const target = data.target;
        server.test = !target || target.reachable
            ? { state: 'ok', text: `Connecté — ${count}${target ? ` · ${target.label} détecté sur le port ${target.port}` : ''}` }
            : { state: 'warn', text: `Serveur prêt (${count}), mais ${target.label} ne répond pas sur le port ${target.port} : ouvrez ${target.label} et démarrez le serveur de son add-on MCP.` };
        server.test.detail = [data.serverName && `${data.serverName} ${data.serverVersion || ''}`.trim(), data.executable].filter(Boolean).join('\n');
    } catch (error) {
        server.test = { state: 'error', text: error.message || uiText('Le serveur MCP ne répond pas.') };
    }
    // The list may have been redrawn while the request was running.
    const current = document.querySelector(`.mcp-server-card[data-mcp-index="${personalMcpServers.indexOf(server)}"]`);
    if (current) {
        mcpShowTest(current, server.test);
        const currentButton = current.querySelector('.mcp-test');
        if (currentButton) currentButton.disabled = false;
    }
}
function renderPersonalMcpServers() {
    const list = $('#mcp-personal-list');
    if (!list) return;
    if (!personalMcpServers.length) {
        list.innerHTML = '<div class="settings-status-row"><span>Aucun serveur personnel</span><strong>Prêt à ajouter</strong></div>';
        return;
    }
    list.innerHTML = personalMcpServers.map((server, index) => {
        const stdio = server.transport === 'stdio';
        const connection = stdio
            ? uiTemplate(`<div class="mcp-server-grid">
                <div class="form-group"><label>Commande</label><input class="mcp-command" value="${mcpEscape(server.command)}" placeholder="blender-mcp, npx, uvx ou chemin complet du programme" spellcheck="false"></div>
                <div class="form-group"><label>Arguments <span class="form-hint">(optionnel)</span></label><input class="mcp-args" value="${mcpEscape(mcpJoinArgs(server.args))}" placeholder="-y @exemple/serveur-mcp" spellcheck="false"></div>
            </div>`)
            : uiTemplate(`<div class="form-group"><label>URL MCP</label><input class="mcp-endpoint" type="url" value="${mcpEscape(server.endpoint)}" placeholder="https://mcp.exemple.com/mcp ou http://127.0.0.1:8000/mcp" spellcheck="false"></div>
            <div class="form-group"><label>Jeton Bearer <span class="form-hint">(optionnel${server.tokenConfigured ? ', déjà enregistré' : ''})</span></label><input class="mcp-token" type="password" value="" placeholder="${server.tokenConfigured ? 'Laisser vide pour conserver le jeton' : 'Aucun jeton requis si le serveur n’en demande pas'}" autocomplete="new-password"></div>`);
        const environment = stdio
            ? uiTemplate(`<div class="form-group mcp-env-group"><label>Variables d’environnement <span class="form-hint">(une par ligne, NOM=valeur${server.envConfigured.length ? ' ; une valeur vide conserve celle déjà enregistrée' : ''})</span></label><textarea class="mcp-env" rows="3" spellcheck="false" placeholder="BLENDER_MCP_PORT=9876">${mcpEscape(mcpEnvText(server.env))}</textarea></div>`)
            : '';
        return uiTemplate(`
        <article class="mcp-server-card" data-mcp-index="${index}">
            <div class="form-group settings-row-group">
                <div class="mcp-server-title">${mcpLogo(server)}<div class="settings-row-copy"><label>${mcpEscape(server.name || 'MCP personnel')}</label><p>${stdio ? 'Programme local (stdio), lancé par zaalis IDE' : 'Serveur Streamable HTTP personnel'}</p></div></div>
                <label class="zs-switch"><input class="mcp-enabled" type="checkbox" ${server.enabled ? 'checked' : ''}><span class="zs-slider"></span></label>
            </div>
            <div class="mcp-server-grid">
                <div class="form-group"><label>Nom</label><input class="mcp-name" value="${mcpEscape(server.name)}" maxlength="120"></div>
                <div class="form-group"><label>Connexion</label><div class="mcp-transport" role="group" aria-label="Type de connexion">
                    <button type="button" data-transport="stdio" aria-pressed="${stdio}">Programme local</button>
                    <button type="button" data-transport="http" aria-pressed="${!stdio}">URL (HTTP)</button>
                </div></div>
            </div>
            ${connection}
            <details class="form-group"><summary>Règles avancées</summary><div class="mcp-server-grid"><div class="form-group"><label>Autoriser (noms d’outils, séparés par virgules)</label><input class="mcp-allow" value="${mcpEscape(server.allow.join(', '))}"></div><div class="form-group"><label>Refuser</label><input class="mcp-deny" value="${mcpEscape(server.deny.join(', '))}"></div></div>${environment}</details>
            <div class="mcp-server-actions">
                <button class="btn btn-ghost mcp-action-btn mcp-test" type="button">Tester la connexion</button>
                <button class="btn btn-ghost mcp-action-btn mcp-remove" type="button">Retirer ce serveur</button>
                <p class="mcp-test-status" role="status" aria-live="polite"></p>
            </div>
        </article>`);
    }).join('');
    list.querySelectorAll('.mcp-server-card').forEach(card => {
        const index = Number(card.dataset.mcpIndex);
        const server = personalMcpServers[index];
        const field = selector => card.querySelector(selector);
        const names = selector => field(selector).value.split(',').map(v => v.trim()).filter(Boolean);
        const sync = () => {
            server.name = field('.mcp-name').value.trim() || 'MCP personnel';
            server.enabled = field('.mcp-enabled').checked;
            server.allow = names('.mcp-allow');
            server.deny = names('.mcp-deny');
            if (server.transport === 'stdio') {
                server.command = field('.mcp-command').value.trim();
                server.args = mcpSplitArgs(field('.mcp-args').value);
                server.env = mcpParseEnv(field('.mcp-env').value);
            } else {
                server.endpoint = field('.mcp-endpoint').value.trim();
                server.token = field('.mcp-token').value.trim();
            }
            server.id = server.id || mcpUniqueId(server.name);
        };
        card.querySelectorAll('input, textarea').forEach(input => input.addEventListener('change', sync));
        card.querySelectorAll('.mcp-transport button').forEach(button => button.addEventListener('click', () => {
            if (button.dataset.transport === server.transport) return;
            sync();
            server.transport = button.dataset.transport;
            server.test = null;
            renderPersonalMcpServers();
        }));
        field('.mcp-test').addEventListener('click', () => { sync(); testPersonalMcp(server, card); });
        field('.mcp-remove').addEventListener('click', () => { personalMcpServers.splice(index, 1); renderPersonalMcpServers(); });
        mcpShowTest(card, server.test);
    });
}
function parseImportedMcpConfig(value) {
    const raw = value && typeof value === 'object' ? value : {};
    if (Array.isArray(raw)) return raw;
    if (Array.isArray(raw.servers)) return raw.servers;
    const named = raw.mcpServers && typeof raw.mcpServers === 'object' ? raw.mcpServers
        : (raw.servers && typeof raw.servers === 'object' ? raw.servers : null);
    if (named) return Object.entries(named).map(([name, config]) => ({ name, ...(config || {}) }));
    return [];
}
async function loadMcpSettings() {
    try {
        loadOpaleStatus();
        loadBlenderStatus();
        loadAllDccStatus();
        const mcpRes = await fetch('/api/mcp');
        if (mcpRes.ok) {
            const data = await mcpRes.json();
            personalMcpServers = [];
            for (const server of (Array.isArray(data.servers) ? data.servers : [])) personalMcpServers.push(newPersonalMcp(server));
            renderPersonalMcpServers();
        }
    } catch {}
}

$('#mcp-add-personal').addEventListener('click', () => { personalMcpServers.push(newPersonalMcp()); renderPersonalMcpServers(); });
$('#mcp-import-config').addEventListener('click', () => $('#mcp-config-file').click());
$('#mcp-config-file').addEventListener('change', async event => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
        const imported = parseImportedMcpConfig(JSON.parse(await file.text()));
        const usable = imported.filter(item => item && typeof item === 'object' && (item.url || item.endpoint || item.command));
        if (!usable.length) throw new Error(uiText('Aucun serveur importable'));
        for (const item of usable) personalMcpServers.push(newPersonalMcp({ ...item, id: mcpUniqueId(item.id || item.name) }));
        renderPersonalMcpServers();
        toast(`${usable.length} serveur MCP importé${usable.length > 1 ? 's' : ''}. Vérifiez-les, puis enregistrez.`);
    } catch {
        toast(uiText('Ce fichier ne contient aucun serveur MCP importable (une URL ou une commande par serveur).'), { icon: '!' });
    } finally { event.target.value = ''; }
});

API_KEY_FIELDS.forEach(provider => {
    const input = $('#key-' + provider);
    if (input) input.dataset.defaultPlaceholder = input.placeholder;
});

// Sensitive writes are explicit and scoped to the section being edited.
async function saveSensitiveSettings(section) {
    if (section === 'api') {
        const keys = {};
        API_KEY_FIELDS.forEach(provider => { const value = ($('#key-' + provider)?.value || '').trim(); if (value) keys[provider] = value; });
        if (Object.keys(keys).length) {
            const response = await fetch('/api/keys', {method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({keys})});
            const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Enregistrement impossible');
            updateApiKeyInputs(data.keys || {});
        }
        await saveCompatSettings();
    }
    if (section === 'mcp') {
        const response = await fetch('/api/mcp', {method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({servers:personalMcpServers.map(mcpPayload)})});
        const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Enregistrement MCP impossible');
        const tests = new Map(personalMcpServers.map(server => [server.id, server.test]));
        personalMcpServers = (data.servers || []).map(server => ({...newPersonalMcp(server),test:tests.get(server.id) || null}));
        renderPersonalMcpServers();
    }
    if (section === 'hardware') {
        const previous = {...state.config};
        try {
            state.config.ollamaUrl = ($('#ollama-url')?.value || 'http://127.0.0.1:11434').trim();
            const response = await fetch('/api/config', {method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({config:sharedHardwareConfigPayload()})});
            const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Enregistrement impossible');
            saveState();
        } catch (error) { state.config = previous; throw error; }
    }
}

// ----- Project: default folder picker -----
const pickFolderBtn = $('#settings-pick-folder-btn');
if (pickFolderBtn) pickFolderBtn.addEventListener('click', async () => {
    try {
        const res = await fetch('/api/pick-folder', { method: 'POST' });
        const data = await res.json();
        if (data && data.path) {
            const inp = $('#settings-default-folder');
            if (inp) inp.value = data.path;
        }
    } catch {}
});

// ----- Privacy: delete history / keys / full reset -----
async function clearLocalHistory() {
    try {
        await fetch('/api/conversations?kind=chat', { method: 'DELETE' });
        await fetch('/api/conversations?kind=agents', { method: 'DELETE' });
    } catch {}
    state.conversations = []; state.currentConvId = null; state.chatHistory = [];
    state.agentConversations = []; state.currentAgentConvId = null; resetContextMeasure();
    const cm = $('#chat-messages'); if (cm) cm.innerHTML = '';
    if (typeof renderHistory === 'function') renderHistory();
    if (typeof updateTokenMeter === 'function') updateTokenMeter();
}

const clearHistBtn = $('#settings-clear-history-btn');
if (clearHistBtn) clearHistBtn.addEventListener('click', async () => {
    const ok = await customConfirm(
        state.language === 'en' ? 'Delete ALL local conversations? This cannot be undone.' : 'Supprimer TOUTES les conversations locales ? Action irréversible.',
        { danger: true, okText: state.language === 'en' ? 'Delete' : 'Supprimer' });
    if (!ok) return;
    await clearLocalHistory();
    toast(state.language === 'en' ? 'History deleted.' : 'Historique supprimé.');
});

const clearKeysBtn = $('#settings-clear-keys-btn');
if (clearKeysBtn) clearKeysBtn.addEventListener('click', async () => {
    const ok = await customConfirm(
        state.language === 'en' ? 'Remove all saved API keys?' : 'Supprimer toutes les clés API enregistrées ?',
        { danger: true, okText: state.language === 'en' ? 'Delete' : 'Supprimer' });
    if (!ok) return;
    try {
        const nulls = {}; API_KEY_FIELDS.forEach(p => nulls[p] = null);
        const res = await fetch('/api/keys', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: nulls }) });
        if (res.ok) { const data = await res.json(); updateApiKeyInputs(data.keys || {}); }
        state.config.keys = { openai: '', anthropic: '', google: '', grok: '', mistral: '', moonshot: '' };
        toast(state.language === 'en' ? 'API keys deleted.' : 'Clés API supprimées.');
    } catch {}
});

const resetBtn = $('#settings-reset-btn');
if (resetBtn) resetBtn.addEventListener('click', async () => {
    const ok = await customConfirm(
        state.language === 'en' ? 'Full reset: erase all local settings, history and preferences on this device?' : 'Réinitialisation complète : effacer tous les réglages locaux, l\'historique et les préférences sur cet appareil ?',
        { danger: true, okText: state.language === 'en' ? 'Reset' : 'Réinitialiser' });
    if (!ok) return;
    await clearLocalHistory();
    try {
        const nulls = {}; API_KEY_FIELDS.forEach(p => nulls[p] = null);
        await fetch('/api/keys', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: nulls }) });
    } catch {}
    try {
        localStorage.removeItem('zaalis-state');
        localStorage.removeItem('zaalis-recent');
    } catch {}
    location.reload();
});

// ----- Updates: check now -----
const checkNowBtn = $('#settings-check-now-btn');
if (checkNowBtn) checkNowBtn.addEventListener('click', async () => {
    const en = state.language === 'en';
    const orig = TRANSLATIONS[state.language || 'fr']['settings-check-now-btn'] || (en ? 'Check' : uiText('Vérifier'));
    checkNowBtn.disabled = true;
    checkNowBtn.textContent = en ? 'Checking…' : 'Recherche…';
    let result = en ? 'Up to date ✓' : uiText('Système à jour ✓');
    try {
        const res = await fetch('/api/check-update');
        const data = res.ok ? await res.json() : {};
        if (data && data.updateAvailable && data.downloadUrl) {
            result = en ? 'Update available' : uiText('Mise à jour dispo');
        }
        // Also refresh the topbar update badge.
        try { await checkForUpdates(); } catch {}
    } catch {
        result = en ? 'Check failed' : uiText('Échec de la vérif');
    }
    // Show the result inside the button, then revert to "Vérifier".
    checkNowBtn.textContent = result;
    setTimeout(() => { checkNowBtn.textContent = orig; checkNowBtn.disabled = false; }, 2500);
});

// ----- Backup: export / import config (NEVER includes API keys) -----
const exportBtn = $('#settings-export-btn');
if (exportBtn) exportBtn.addEventListener('click', () => {
    const { keys, ...safeConfig } = state.config;
    const payload = {
        _type: 'zaalis-config', _version: 1,
        config: safeConfig,
        language: state.language,
        profile: { pseudo: state.profile?.pseudo || '' }
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'zaalis-config.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(state.language === 'en' ? 'Configuration exported.' : 'Configuration exportée.');
});

const importBtn = $('#settings-import-btn');
const importFile = $('#settings-import-file');
if (importBtn && importFile) {
    importBtn.addEventListener('click', () => importFile.click());
    importFile.addEventListener('change', async () => {
        const file = importFile.files && importFile.files[0];
        importFile.value = '';
        if (!file) return;
        try {
            const text = await file.text();
            const data = JSON.parse(text);
            if (!data || data._type !== 'zaalis-config' || !data.config) throw new Error('format');
            // Never import API keys; keep the current (secure) ones untouched.
            const { keys, ...incoming } = data.config;
            Object.assign(state.config, incoming);
            if (data.language) state.language = data.language;
            if (data.profile && data.profile.pseudo) state.profile.pseudo = data.profile.pseudo;
            saveState();
            applyAppearance();
            if (typeof setLanguage === 'function') setLanguage(state.language);
            populateSettingsControls();
            toast(state.language === 'en' ? 'Configuration imported.' : 'Configuration importée.');
        } catch {
            toast(state.language === 'en' ? 'Invalid configuration file.' : 'Fichier de configuration invalide.');
        }
    });
}

// ----- Ollama models manager (Settings) -----
function renderOllamaModels() {
    const box = $('#ollama-models-list');
    if (!box) return;
    const list = _installedModels.size ? Array.from(_installedModels).sort() : (state.config.ollamaModels || []);
    box.innerHTML = '';
    if (!list.length) {
        box.innerHTML = `<span class="ollama-empty">${state.language === 'en' ? 'No model added yet.' : 'Aucun modèle ajouté.'}</span>`;
        return;
    }
    list.forEach(name => {
        const chip = document.createElement('div');
        chip.className = 'ollama-chip';
        const span = document.createElement('span');
        span.textContent = name;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.textContent = '×';
        rm.title = state.language === 'en' ? 'Remove' : 'Retirer';
        rm.addEventListener('click', () => removeOllamaModel(name));
        chip.appendChild(span);
        chip.appendChild(rm);
        box.appendChild(chip);
    });
}
function addOllamaModel(name) {
    name = (name || '').trim();
    if (!name) return;
    if (!state.config.ollamaModels) state.config.ollamaModels = [];
    if (state.config.ollamaModels.includes(name)) return;
    state.config.ollamaModels.push(name);
    saveState();
    renderOllamaModels();
    if (modelSelect.value === 'local') updateSubmodelDropdown();
    refreshOllamaAgentSelect();
}
function removeOllamaModel(name) {
    state.config.ollamaModels = (state.config.ollamaModels || []).filter(m => m !== name);
    saveState();
    renderOllamaModels();
    if (modelSelect.value === 'local') updateSubmodelDropdown();
    refreshOllamaAgentSelect();
}
// Keep the Ollama agent's model dropdown in sync with the managed list.
function setAgentModelOptions(sel, list, labeler, emptyLabel) {
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = '';
    if (!list.length) {
        const o = document.createElement('option');
        o.value = '';
        o.textContent = emptyLabel;
        o.disabled = true;
        o.selected = true;
        sel.appendChild(o);
        return;
    }
    list.forEach(s => {
        const o = document.createElement('option');
        o.value = s;
        o.textContent = labeler(s);
        o.title = s;
        sel.appendChild(o);
    });
    if (list.includes(prev)) sel.value = prev;
}
function refreshOllamaAgentSelect() {
    const list = (state.config.ollamaModels && state.config.ollamaModels.length) ? state.config.ollamaModels : SUBMODELS.local;
    setAgentModelOptions(
        $('.agent-model-select[data-agent="local"]'),
        list,
        s => /^hf\.co\//i.test(s) ? prettyModelLabel(s) : s,
        state.language === 'en' ? 'No Ollama model' : 'Aucun modele Ollama'
    );
}
function refreshGgufAgentSelect() {
    setAgentModelOptions(
        $('.agent-model-select[data-agent="gguf"]'),
        state.config.ggufModels || [],
        s => String(s || '').replace(/\.gguf$/i, ''),
        (TRANSLATIONS[state.language || 'fr'] && TRANSLATIONS[state.language || 'fr']['gguf-agent-empty']) || uiText('Aucun modele GGUF installe')
    );
}
const olAdd = $('#ollama-model-add'), olInput = $('#ollama-model-input');
if (olAdd) olAdd.addEventListener('click', () => { addOllamaModel(olInput.value); olInput.value = ''; olInput.focus(); });
if (olInput) olInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addOllamaModel(olInput.value); olInput.value = ''; } });
const olDetect = $('#ollama-detect');
if (olDetect) olDetect.addEventListener('click', async () => {
    const lang = state.language || 'fr';
    const original = olDetect.innerHTML;
    olDetect.textContent = lang === 'en' ? 'Detecting…' : 'Détection…';
    try {
        const url = encodeURIComponent($('#ollama-url').value.trim() || 'http://127.0.0.1:11434');
        const res = await fetch('/api/ollama-models?url=' + url);
        const data = await res.json();
        const found = (data.models || []);
        if (found.length) { found.forEach(addOllamaModel); olDetect.textContent = (lang === 'en' ? 'Found ' : 'Trouvés : ') + found.length; }
        else olDetect.textContent = lang === 'en' ? 'No model found' : 'Aucun modèle trouvé';
    } catch {
        olDetect.textContent = lang === 'en' ? 'Ollama unreachable' : 'Ollama injoignable';
    }
    setTimeout(() => { olDetect.innerHTML = original; }, 2200);
});

// ----- Ollama model catalog (install / uninstall + Hugging Face search) -----
let _installedModels = new Set();           // normalized names actually present in Ollama
let _installedGgufModels = new Set();       // installed *.gguf file names
let catalogInstallTarget = 'gguf';          // 'gguf' by default; Ollama stays available
const normName = n => (n && n.includes(':')) ? n : (n + ':latest');
function isInstalled(name) {
    if (_installedModels.has(normName(name))) return true;
    // HF models: match by prefix (quant suffix may differ).
    for (const m of _installedModels) { if (m.startsWith(name + ':') || m === name) return true; }
    return false;
}
async function refreshInstalled() {
    try {
        const url = encodeURIComponent(state.config.ollamaUrl || 'http://127.0.0.1:11434');
        const res = await fetch('/api/ollama-models?url=' + url);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        _installedModels = new Set((data.models || []).map(normName));
    } catch { _installedModels = new Set((state.config.ollamaModels || []).map(normName)); }
}
function ggufFileName(fileOrPath) {
    return String(fileOrPath || '').split(/[\\/]/).pop();
}
function isGgufInstalled(file) {
    const base = ggufFileName(file).toLowerCase();
    if (!base) return false;
    for (const m of _installedGgufModels) {
        if (m.toLowerCase() === base) return true;
    }
    return false;
}
async function refreshGgufInstalled() {
    await loadGgufModels();
    _installedGgufModels = new Set(state.config.ggufModels || []);
}
async function refreshCatalogInstalled() {
    if (catalogInstallTarget === 'gguf') await refreshGgufInstalled();
    else await refreshInstalled();
}
function cardTarget(card) {
    return card?.dataset?.target || catalogInstallTarget || 'gguf';
}

// Build the action button(s) inside a catalog card based on install state.
function setCardActions(card, name) {
    const lang = state.language || 'fr';
    const actions = card.querySelector('.cat-actions');
    const target = cardTarget(card);
    const ggufFile = card.dataset.ggufFile || '';
    const installed = target === 'gguf' ? (ggufFile && isGgufInstalled(ggufFile)) : isInstalled(name);
    actions.innerHTML = '';
    if (installed) {
        const un = document.createElement('button');
        un.className = 'cat-uninstall'; un.type = 'button';
        un.textContent = lang === 'en' ? 'Uninstall' : 'Désinstaller';
        un.addEventListener('click', () => target === 'gguf' ? uninstallGgufModel(ggufFile, card) : uninstallModel(name, card));
        actions.appendChild(un);
    } else {
        const ins = document.createElement('button');
        ins.className = 'cat-install'; ins.type = 'button';
        ins.textContent = lang === 'en' ? 'Install' : 'Installer';
        ins.addEventListener('click', () => {
            if (target === 'gguf') {
                card.dataset.ggufFile ? installGgufFromCatalog(card.dataset.ggufRepo, card.dataset.ggufFile, card) : expandQuants(card);
            } else {
                // HF models -> let the user pick a quantization first (like LM Studio).
                card.dataset.hf === '1' ? expandQuants(card) : installModel(name, card);
            }
        });
        actions.appendChild(ins);
    }
}

function buildCard(name, label, size, tags, desc, extra, isHf, opts = {}) {
    const card = document.createElement('div');
    card.className = 'cat-card';
    card.dataset.name = name;
    if (isHf) card.dataset.hf = '1';
    card.dataset.target = opts.target || catalogInstallTarget;
    if (opts.ggufRepo) card.dataset.ggufRepo = opts.ggufRepo;
    if (opts.ggufFile) card.dataset.ggufFile = opts.ggufFile;
    card.innerHTML = uiTemplate(`
        <div class="cat-top"><span class="cat-name">${label}</span><span class="cat-size">${size || ''}</span></div>
        ${(tags && tags.length) ? `<div class="cat-tags">${tags.map(t => `<span class="cat-tag ${t}">${t}</span>`).join('')}</div>` : ''}
        <div class="cat-desc">${desc || ''}</div>
        ${extra || ''}
        <div class="cat-actions"></div>
        <div class="cat-progress" style="display:none"><div class="pbar"><div class="pfill"></div></div><div class="ptext"></div></div>`);
    const nameEl = card.querySelector('.cat-name');
    if (nameEl) nameEl.title = label || name;
    setCardActions(card, name);
    return card;
}

// Open a clean modal to pick a quantization (Q4_K_M, Q6_K, Q8_0...).
async function expandQuants(card) {
    const lang = state.language || 'fr';
    const target = cardTarget(card);
    const repo = (card.dataset.ggufRepo || card.dataset.name || '').replace(/^hf\.co\//, '');
    const grid = $('#quant-grid');
    $('#quant-title').textContent = (lang === 'en' ? 'Choose a version — ' : 'Choisir une version — ') + repo.split('/').pop();
    grid.innerHTML = `<div class="catalog-empty">${lang === 'en' ? 'Loading options…' : 'Chargement…'}</div>`;
    $('#quant-modal').classList.add('active');
    let quants = [];
    try {
        const res = await fetch('/api/hf-files?id=' + encodeURIComponent(repo));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        quants = data.quants || [];
    } catch {}
    if (!quants.length) {
        $('#quant-modal').classList.remove('active');
        if (target === 'gguf') {
            showToast(lang === 'en' ? 'No GGUF file' : 'Aucun fichier GGUF',
                lang === 'en' ? 'No downloadable GGUF file was found for this model.' : 'Aucun fichier GGUF telechargeable trouve pour ce modele.',
                { icon: '!' });
        } else {
            installModel('hf.co/' + repo, card); // no quant detected -> install repo default
        }
        return;
    }
    grid.innerHTML = '';
    quants.forEach(qd => {
        const go = qd.size >= 1e9 ? (qd.size / 1e9).toFixed(1) + ' Go' : Math.round(qd.size / 1e6) + ' Mo';
        const opt = document.createElement('button');
        opt.className = 'quant-opt'; opt.type = 'button';
        opt.innerHTML = `<span class="quant-q">${qd.quant}</span><span class="quant-size">${go}</span>`;
        opt.addEventListener('click', () => {
            $('#quant-modal').classList.remove('active');
            if (target === 'gguf') {
                if (!qd.file) {
                    showToast(lang === 'en' ? 'Missing file' : 'Fichier manquant',
                        lang === 'en' ? 'No GGUF file was returned for this quantization.' : 'Aucun fichier GGUF retourne pour cette quantization.',
                        { icon: '!' });
                    return;
                }
                installGgufFromCatalog(repo, qd.file, card);
            } else {
                installModel('hf.co/' + repo + ':' + qd.quant, card);
            }
        });
        grid.appendChild(opt);
    });
}

// Detect actually-installed Ollama models and use them as the model list.
async function syncOllamaModels() {
    try {
        const url = encodeURIComponent(state.config.ollamaUrl || 'http://127.0.0.1:11434');
        const res = await fetch('/api/ollama-models?url=' + url);
        if (!res.ok) return;
        const data = await res.json();
        const list = data.models || [];
        if (list.length) {
            state.config.ollamaModels = list;
            saveState();
            if (modelSelect.value === 'local') updateSubmodelDropdown();
            refreshOllamaAgentSelect();
        }
    } catch {}
}

// ----- GGUF models manager (local llama.cpp engine — no Ollama) -----
function renderGgufModels() {
    const box = $('#gguf-models-list');
    if (!box) return;
    const list = state.config.ggufModels || [];
    box.innerHTML = '';
    if (!list.length) {
        box.innerHTML = `<span class="ollama-empty">${state.language === 'en' ? 'No GGUF model installed yet.' : 'Aucun modèle GGUF installé.'}</span>`;
        return;
    }
    list.forEach(name => {
        const chip = document.createElement('div');
        chip.className = 'ollama-chip';
        const span = document.createElement('span');
        span.textContent = name.replace(/\.gguf$/i, '');
        span.title = name;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.textContent = '×';
        rm.title = state.language === 'en' ? 'Delete' : 'Supprimer';
        rm.addEventListener('click', () => deleteGguf(name));
        chip.appendChild(span);
        chip.appendChild(rm);
        box.appendChild(chip);
    });
}

// Fetch installed GGUF models + engine status from the server.
async function loadGgufModels() {
    try {
        const res = await fetch('/api/gguf-models');
        if (!res.ok) return;
        const data = await res.json();
        state.config.ggufModels = (data.models || []).map(m => m.name);
        saveState();
        const st = $('#gguf-engine-status');
        if (st) {
            const v = (data.variant || 'cpu').toUpperCase();
            const selected = state.config.ggufVariant ? state.config.ggufVariant.toUpperCase() : v;
            st.textContent = (state.language === 'en' ? 'Engine: ' : 'Moteur : ') + selected + (data.running ? ' • ON' : '');
        }
        const detected = $('#gguf-detected-variant');
        if (detected) detected.textContent = (data.variant || 'cpu').toUpperCase();
        const autoOpt = $('#gguf-variant-select option[value=""]');
        if (autoOpt) {
            const v = (data.variant || 'cpu').toUpperCase();
            autoOpt.textContent = state.language === 'en' ? `Auto (${v})` : `Auto (${v})`;
        }
        renderGgufModels();
        refreshGgufAgentSelect();
        if (modelSelect.value === 'gguf') {
            updateSubmodelDropdown();
            if (typeof createCustomSelect === 'function') createCustomSelect('ai-submodel');
            window.ZaalisWorkspace?.refreshCapabilities(true);
        }
        // Keep the topbar model loader in sync with installed models + engine state.
        if (typeof syncModelLoader === 'function') syncModelLoader(data);
    } catch {}
}

async function deleteGguf(name) {
    const lang = state.language || 'fr';
    try {
        const res = await fetch('/api/gguf-delete', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || ('HTTP ' + res.status));
    } catch (e) {
        showToast(lang === 'en' ? 'Delete failed' : 'Suppression impossible', e.message || String(e), { icon: '!' });
    }
    await loadGgufModels();
    if (!$('#catalog-pane-installed')?.classList.contains('hidden')) renderInstalledCatalog();
}

// Download a GGUF from a HF repo+file (or a direct URL), streaming progress.
let _ggufPulling = false;
async function installGguf() {
    if (_ggufPulling) return;
    const lang = state.language || 'fr';
    const repo = ($('#gguf-repo-input').value || '').trim();
    const fileOrUrl = ($('#gguf-file-input').value || '').trim();
    let qs = '';
    if (/^https?:\/\//i.test(repo)) qs = 'url=' + encodeURIComponent(repo);
    else if (/^https?:\/\//i.test(fileOrUrl)) qs = 'url=' + encodeURIComponent(fileOrUrl);
    else if (repo && fileOrUrl) qs = 'repo=' + encodeURIComponent(repo) + '&file=' + encodeURIComponent(fileOrUrl);
    else {
        showToast(lang === 'en' ? 'Missing info' : 'Info manquante',
            lang === 'en' ? 'Enter a HF repo + a .gguf file, or a full URL.' : 'Entre un repo HF + un fichier .gguf, ou une URL complète.',
            { icon: 'ℹ️' });
        return;
    }

    const prog = $('#gguf-progress'), fill = $('#gguf-pfill'), text = $('#gguf-ptext');
    if (prog) prog.style.display = 'block';
    if (fill) fill.style.width = '0%';
    if (text) text.textContent = lang === 'en' ? 'Starting…' : 'Démarrage…';
    _ggufPulling = true;
    try {
        const res = await fetch('/api/gguf-pull?' + qs);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        const mb = n => (n / 1e6).toFixed(0);
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop();
            for (const line of lines) {
                if (!line.trim()) continue;
                let o; try { o = JSON.parse(line); } catch { continue; }
                if (o.status === 'downloading' && o.total) {
                    const pct = Math.round(o.completed / o.total * 100);
                    if (fill) fill.style.width = pct + '%';
                    if (text) text.textContent = `${pct}% (${mb(o.completed)} / ${mb(o.total)} Mo)`;
                } else if (o.status === 'success') {
                    if (fill) fill.style.width = '100%';
                    if (text) text.textContent = lang === 'en' ? 'Installed ✓' : 'Installé ✓';
                } else if (o.status === 'error') {
                    if (text) text.textContent = (lang === 'en' ? 'Error: ' : 'Erreur : ') + (o.error || '');
                }
            }
        }
        $('#gguf-repo-input').value = '';
        $('#gguf-file-input').value = '';
        await loadGgufModels();
    } catch (e) {
        if (text) text.textContent = (lang === 'en' ? 'Error: ' : 'Erreur : ') + (e.message || e);
    } finally {
        _ggufPulling = false;
        setTimeout(() => { if (prog) prog.style.display = 'none'; }, 2500);
    }
}

const ggAdd = $('#gguf-model-add');
if (ggAdd) ggAdd.addEventListener('click', installGguf);
['#gguf-repo-input', '#gguf-file-input'].forEach(sel => {
    const el = $(sel);
    if (el) el.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); installGguf(); } });
});

// Curated catalog (filtered by the unified search bar).
function renderCatalog() {
    const grid = $('#catalog-grid');
    if (!grid) return;
    const q = ($('#catalog-search-input') ? $('#catalog-search-input').value.trim().toLowerCase() : '');
    const source = catalogInstallTarget === 'gguf' ? (window.GGUF_CATALOG || []) : (window.OLLAMA_CATALOG || []);
    const list = source.filter(m => {
        if (!q) return true;
        return ((m.name || m.repo || '') + ' ' + m.label + ' ' + (m.desc || '') + ' ' + (m.tags || []).join(' ')).toLowerCase().includes(q);
    });
    grid.innerHTML = '';
    if (!list.length) { grid.innerHTML = `<div class="catalog-empty">${state.language === 'en' ? 'No model.' : 'Aucun modèle.'}</div>`; return; }
    list.forEach(m => {
        if (catalogInstallTarget === 'gguf') {
            grid.appendChild(buildCard('hf.co/' + m.repo, m.label, m.size, m.tags, m.desc, '', true, {
                target: 'gguf',
                ggufRepo: m.repo,
                ggufFile: m.file || '',
            }));
        } else {
            grid.appendChild(buildCard(m.name, m.label, m.size, m.tags, m.desc, '', false, { target: 'ollama' }));
        }
    });
}

function renderInstalledCatalog() {
    const grid = $('#installed-grid');
    if (!grid) return;
    const lang = state.language || 'fr';
    const q = ($('#catalog-search-input') ? $('#catalog-search-input').value.trim().toLowerCase() : '');
    grid.innerHTML = '';
    if (catalogInstallTarget === 'gguf') {
        const source = state.config.ggufModels || [];
        const list = source.filter(file => {
            if (!q) return true;
            return String(file || '').replace(/\.gguf$/i, '').toLowerCase().includes(q);
        });
        if (!list.length) {
            grid.innerHTML = `<div class="catalog-empty">${q ? (lang === 'en' ? 'No installed GGUF model matches.' : 'Aucun modele GGUF installe ne correspond.') : (lang === 'en' ? 'No GGUF model installed.' : 'Aucun modele GGUF installe.')}</div>`;
            return;
        }
        list.forEach(file => {
            const label = file.replace(/\.gguf$/i, '');
            grid.appendChild(buildCard('gguf://' + file, label, '', ['local'], lang === 'en' ? 'Installed local GGUF model.' : 'Modele GGUF local installe.', '', false, {
                target: 'gguf',
                ggufRepo: '',
                ggufFile: file,
            }));
        });
        return;
    }

    const source = _installedModels.size ? Array.from(_installedModels).sort() : (state.config.ollamaModels || []);
    const list = source.filter(name => !q || String(name || '').toLowerCase().includes(q));
    if (!list.length) {
        grid.innerHTML = `<div class="catalog-empty">${q ? (lang === 'en' ? 'No installed Ollama model matches.' : 'Aucun modele Ollama installe ne correspond.') : (lang === 'en' ? 'No Ollama model installed.' : 'Aucun modele Ollama installe.')}</div>`;
        return;
    }
    list.forEach(name => {
        grid.appendChild(buildCard(name, name, '', ['local'], lang === 'en' ? 'Installed Ollama model.' : 'Modele Ollama installe.', '', false, { target: 'ollama' }));
    });
}

// --- Hugging Face helpers ---
async function fetchHf(q, sort, limit) {
    const res = await fetch(`/api/hf-search?q=${encodeURIComponent(q || '')}&sort=${sort}&limit=${limit}`);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    return data.models || [];
}
// Estimate the GGUF (Q4) download size from the parameter count in the name.
function estimateGgufSize(id) {
    const s = (id || '').toLowerCase();
    let params = 0;
    let m = s.match(/(\d+)\s*x\s*(\d+(?:\.\d+)?)\s*b/); // e.g. 8x7b
    if (m) params = parseFloat(m[1]) * parseFloat(m[2]);
    else { m = s.match(/(\d+(?:\.\d+)?)\s*b(?![a-z0-9])/); if (m) params = parseFloat(m[1]); }
    if (!params || params > 2000) return '';
    const go = params * 0.62; // ~Q4_K_M
    return '~' + (go >= 10 ? Math.round(go) : go.toFixed(1)) + ' Go';
}
function renderHfCards(grid, models) {
    grid.innerHTML = '';
    if (!models.length) { grid.innerHTML = `<div class="catalog-empty">${state.language === 'en' ? 'No model found.' : 'Aucun modèle trouvé.'}</div>`; return; }
    models.forEach(m => {
        const name = 'hf.co/' + m.id;
        const owner = m.id.split('/')[0];
        const repo = m.id.split('/').slice(1).join('/') || m.id;
        const desc = (m.pipeline ? m.pipeline + ' · ' : '') + (state.language === 'en' ? 'by ' : 'par ') + owner;
        const extra = `<div class="cat-dl">⬇ ${(m.downloads || 0).toLocaleString()} · ♥ ${m.likes || 0}</div>`;
        grid.appendChild(buildCard(name, repo, estimateGgufSize(m.id), (m.tags || []).slice(0, 4), desc, extra, true, {
            target: catalogInstallTarget,
            ggufRepo: m.id,
        }));
    });
}

// Default HF view (empty search): trending + most downloaded sections.
async function showHfDefault() {
    $('#hf-default').classList.remove('hidden');
    $('#hf-grid').classList.add('hidden');
    const pop = $('#hf-popular'), dl = $('#hf-downloads');
    const ld = `<div class="catalog-empty">${state.language === 'en' ? 'Loading…' : 'Chargement…'}</div>`;
    pop.innerHTML = ld;
    dl.innerHTML = ld;
    try {
        const [trending, downloads] = await Promise.all([fetchHf('', 'trendingScore', 12), fetchHf('', 'downloads', 12)]);
        renderHfCards(pop, trending);
        renderHfCards(dl, downloads);
    } catch (e) {
        pop.innerHTML = `<div class="catalog-empty">${(state.language === 'en' ? 'Error: ' : 'Erreur : ') + e.message}</div>`;
        dl.innerHTML = '';
    }
}

let _hfSeq = 0;
async function hfSearch(q) {
    const grid = $('#hf-grid');
    if (!grid) return;
    $('#hf-default').classList.add('hidden');
    grid.classList.remove('hidden');
    const seq = ++_hfSeq;
    if (!grid.querySelector('.cat-card')) {
        grid.innerHTML = `<div class="catalog-empty">${state.language === 'en' ? 'Searching…' : 'Recherche…'}</div>`;
    }
    try {
        const models = await fetchHf(q, 'downloads', 40);
        if (seq !== _hfSeq) return;
        renderHfCards(grid, models);
    } catch (e) {
        if (seq !== _hfSeq) return;
        grid.innerHTML = `<div class="catalog-empty">${(state.language === 'en' ? 'Error: ' : 'Erreur : ') + e.message}</div>`;
    }
}

// ==========================================================
//  AUTO-UPDATE LOGIC
// ==========================================================
let pendingUpdateUrl = null;
let downloadedUpdatePath = null;

async function checkForUpdates() {
    try {
        // Use server-side proxy to avoid CSP/CORS issues
        const res = await fetch('/api/check-update');
        if (!res.ok) return;
        const data = await res.json();

        const btn = document.getElementById('app-update-btn');
        const version = document.getElementById('app-version');
        if (version && data.currentVersion) version.textContent = `v${String(data.currentVersion).replace(/^v/i, '')}`;
        if (data.downloadUrl && data.updateAvailable) {
            pendingUpdateUrl = data.downloadUrl;
            if (btn) {
                btn.classList.remove('hidden');
                btn.classList.remove('version-label');
                btn.disabled = false;
                const label = btn.querySelector('span');
                if (label) {
                    label.dataset.i18n = 'update-btn';
                    label.textContent = uiText("Mise a jour disponible");
                }
                btn.onclick = () => {
                    const releaseNameEl = document.getElementById('update-release-name');
                    const progContainer = document.getElementById('update-progress-container');
                    const waiting = document.getElementById('update-waiting');
                    const statusText = document.getElementById('update-status-text');
                    const progressBar = document.getElementById('update-progress-bar');
                    const stepDownload = document.getElementById('update-step-download');
                    const stepInstall = document.getElementById('update-step-install');
                    if (releaseNameEl) releaseNameEl.textContent = data.name || data.tag_name;
                    if (progContainer) progContainer.classList.remove('hidden');
                    if (waiting) waiting.classList.add('hidden');
                    // Deja installe ce tag et la version n'a pas bouge : le fichier
                    // publie n'a pas ete compile a la version que le tag annonce.
                    // Sans ce message, la mise a jour se represente sans fin et
                    // semble echouer alors qu'elle a reussi.
                    if (statusText) statusText.textContent = data.tagMismatch
                        ? `Deja installe. Le fichier publie sous ${data.tag_name} contient la version ${data.currentVersion} : republiez un zaalis-setup.exe compile en ${String(data.tag_name || '').replace(/^v/i, '')}.`
                        : uiText("Pret a telecharger");
                    if (progressBar) progressBar.style.width = '0%';
                    if (stepDownload) {
                        stepDownload.classList.add('active');
                        stepDownload.classList.remove('done');
                    }
                    if (stepInstall) {
                        stepInstall.classList.remove('active', 'done');
                    }
                    downloadedUpdatePath = null;
                    if (confirmUpdateBtn) {
                        confirmUpdateBtn.disabled = false;
                        confirmUpdateBtn.textContent = "Telecharger";
                        confirmUpdateBtn.classList.remove('btn-warning');
                        confirmUpdateBtn.classList.add('btn-primary');
                        confirmUpdateBtn.onclick = null;
                    }
                    const cancelBtn = document.getElementById('cancel-update-btn');
                    if (cancelBtn) {
                        cancelBtn.disabled = false;
                        cancelBtn.textContent = uiText("Annuler");
                        cancelBtn.classList.remove('hidden');
                    }
                    $('#update-modal').classList.add('active');
                };
            }
        } else if (btn) {
            pendingUpdateUrl = null;
            btn.classList.add('hidden');
            btn.onclick = null;
        }
    } catch (err) {
        console.error("Update check failed:", err);
    }
}

// Update modal logic
const confirmUpdateBtn = document.getElementById('confirm-update-btn');
if (confirmUpdateBtn) {
    confirmUpdateBtn.addEventListener('click', async () => {
        if (!pendingUpdateUrl) return;
        if (downloadedUpdatePath) return;

        confirmUpdateBtn.disabled = true;
        const cancelBtn = document.getElementById('cancel-update-btn');
        if (cancelBtn) cancelBtn.disabled = true;
        const statusText = document.getElementById('update-status-text');
        const progressBar = document.getElementById('update-progress-bar');
        const progContainer = document.getElementById('update-progress-container');
        const waiting = document.getElementById('update-waiting');
        const stepDownload = document.getElementById('update-step-download');
        const stepInstall = document.getElementById('update-step-install');

        if (progContainer) progContainer.classList.remove('hidden');
        if (waiting) waiting.classList.add('hidden');
        if (progressBar) progressBar.style.width = '0%';
        if (stepDownload) stepDownload.classList.add('active');
        if (stepInstall) stepInstall.classList.remove('active');
        statusText.textContent = uiText("Telechargement en cours...");

        try {
            const res = await fetch('/api/update/download', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: pendingUpdateUrl })
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            if (data.error) throw new Error(data.error);

            const interval = setInterval(async () => {
                try {
                    const pRes = await fetch('/api/update/progress');
                    if (!pRes.ok) return;
                    const pData = await pRes.json();

                    if (pData.progress >= 0) {
                        progressBar.style.width = pData.progress + '%';
                        statusText.textContent = `Telechargement: ${pData.progress}%`;
                    }

                    if (pData.progress === 100) {
                        clearInterval(interval);
                        if (progContainer) progContainer.classList.remove('hidden');
                        if (waiting) waiting.classList.add('hidden');
                        progressBar.style.width = '100%';
                        // Sert de drapeau "deja telecharge" : le serveur retient
                        // le vrai chemin, l'UI n'a pas a le connaitre.
                        downloadedUpdatePath = pData.dest || data.dest || 'zaalis-update.exe';
                        if (stepDownload) {
                            stepDownload.classList.remove('active');
                            stepDownload.classList.add('done');
                        }
                        if (stepInstall) stepInstall.classList.add('active');
                        statusText.textContent = uiText("Telechargement termine. L'IDE va se fermer, s'installer et redemarrer tout seul.");
                        // Un seul bouton orange : l'installation se fait en silence
                        // (aucun assistant) puis l'IDE se relance sur la nouvelle version.
                        if (cancelBtn) cancelBtn.classList.add('hidden');
                        confirmUpdateBtn.disabled = false;
                        confirmUpdateBtn.classList.remove('btn-primary');
                        confirmUpdateBtn.classList.add('btn-warning');
                        confirmUpdateBtn.textContent = uiText("Installer et redemarrer");
                        confirmUpdateBtn.onclick = async () => {
                            confirmUpdateBtn.disabled = true;
                            confirmUpdateBtn.textContent = "Installation...";
                            statusText.textContent = uiText("Remplacement des fichiers en cours... l'IDE redemarre dans quelques secondes.");
                            try {
                                const iRes = await fetch('/api/update/install', { method: 'POST' });
                                // Le serveur se coupe juste apres avoir repondu : une
                                // reponse manquante n'est pas une erreur ici.
                                if (iRes.ok) return;
                                const iData = await iRes.json().catch(() => ({}));
                                throw new Error(iData.error || 'HTTP ' + iRes.status);
                            } catch (err) {
                                if (err && err.name === 'TypeError') return; // serveur deja arrete
                                statusText.textContent = uiText("Erreur: ") + err.message;
                                confirmUpdateBtn.disabled = false;
                                confirmUpdateBtn.textContent = uiText("Installer et redemarrer");
                            }
                        };
                    } else if (pData.progress < 0) {
                        clearInterval(interval);
                        statusText.textContent = uiText("Erreur lors du telechargement.");
                        confirmUpdateBtn.disabled = false;
                        if (cancelBtn) cancelBtn.disabled = false;
                    }
                } catch (err) {
                    clearInterval(interval);
                    statusText.textContent = uiText("Erreur: ") + err.message;
                    confirmUpdateBtn.disabled = false;
                    if (cancelBtn) cancelBtn.disabled = false;
                }
            }, 500);

        } catch (err) {
            statusText.textContent = uiText("Erreur: ") + err.message;
            confirmUpdateBtn.disabled = false;
            if (cancelBtn) cancelBtn.disabled = false;
        }
    });
}

// Apply the unified search bar to whichever tab is active.
function applyCatalogSearch() {
    const q = $('#catalog-search-input').value.trim();
    const hfActive = !$('#catalog-pane-hf').classList.contains('hidden');
    const installedActive = !$('#catalog-pane-installed').classList.contains('hidden');
    if (installedActive) renderInstalledCatalog();
    else if (hfActive) { q ? hfSearch(q) : showHfDefault(); }
    else { renderCatalog(); }
}

async function installGgufFromCatalog(repo, file, card) {
    const lang = state.language || 'fr';
    const actions = card.querySelector('.cat-actions');
    const prog = card.querySelector('.cat-progress');
    const pfill = card.querySelector('.pfill');
    const ptext = card.querySelector('.ptext');
    actions.innerHTML = '';
    prog.style.display = 'block';
    pfill.style.width = '0%';
    ptext.textContent = lang === 'en' ? 'Starting...' : 'Demarrage...';

    prog.querySelectorAll('.cat-cancel').forEach(b => b.remove());
    const cancel = document.createElement('button');
    cancel.className = 'cat-cancel'; cancel.type = 'button';
    cancel.textContent = lang === 'en' ? 'Cancel' : 'Annuler';
    cancel.disabled = true;
    prog.appendChild(cancel);

    try {
        const qs = 'repo=' + encodeURIComponent(repo) + '&file=' + encodeURIComponent(file);
        const res = await fetch('/api/gguf-pull?' + qs);
        if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '', installedName = '', taskId = '';
        const mb = n => (n / 1e6).toFixed(0);
        cancel.addEventListener('click', async () => {
            if (!taskId) return;
            cancel.disabled = true;
            cancel.textContent = lang === 'en' ? 'Canceling...' : 'Annulation...';
            await fetch('/api/gguf-pull-cancel', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: taskId })
            }).catch(() => {});
        });
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const lines = buf.split('\n'); buf = lines.pop();
            for (const line of lines) {
                if (!line.trim()) continue;
                let o; try { o = JSON.parse(line); } catch { continue; }
                if (o.id && !taskId) {
                    taskId = o.id;
                    cancel.disabled = false;
                }
                if (o.status === 'downloading' && o.total) {
                    const pct = Math.round((o.completed || 0) / o.total * 100);
                    pfill.style.width = pct + '%';
                    ptext.textContent = `${pct}% (${mb(o.completed || 0)} / ${mb(o.total)} Mo)`;
                } else if (o.status === 'success') {
                    installedName = o.name || ggufFileName(file);
                    pfill.style.width = '100%';
                    ptext.textContent = lang === 'en' ? 'Installed' : 'Installe';
                } else if (o.status === 'canceled') {
                    throw new DOMException('Canceled', 'AbortError');
                } else if (o.status === 'error') {
                    throw new Error(o.error || 'download failed');
                }
            }
        }
        cancel.remove();
        prog.style.display = 'none';
        card.dataset.ggufFile = installedName || ggufFileName(file);
        await refreshGgufInstalled();
        setCardActions(card, card.dataset.name);
        if (modelSelect.value === 'gguf') updateSubmodelDropdown();
    } catch (e) {
        cancel.remove();
        prog.style.display = 'none';
        pfill.style.width = '0%';
        if (e && e.name === 'AbortError') ptext.textContent = lang === 'en' ? 'Canceled' : 'Annule';
        else ptext.textContent = (lang === 'en' ? 'Error: ' : 'Erreur : ') + e.message;
        setCardActions(card, card.dataset.name);
    }
}

async function uninstallGgufModel(file, card) {
    const lang = state.language || 'fr';
    const ok = await customConfirm(ggufFileName(file), {
        title: lang === 'en' ? 'Delete this GGUF model?' : 'Supprimer ce modele GGUF ?',
        okText: lang === 'en' ? 'Delete' : 'Supprimer',
        danger: true
    });
    if (!ok) return;
    const un = card.querySelector('.cat-uninstall');
    if (un) { un.disabled = true; un.textContent = lang === 'en' ? 'Deleting...' : 'Suppression...'; }
    try {
        const res = await fetch('/api/gguf-delete', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: ggufFileName(file) })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || ('HTTP ' + res.status));
        await refreshGgufInstalled();
        renderGgufModels();
        setCardActions(card, card.dataset.name);
        if (!$('#catalog-pane-installed')?.classList.contains('hidden')) renderInstalledCatalog();
    } catch {
        if (un) { un.disabled = false; un.textContent = lang === 'en' ? 'Error' : 'Erreur'; setTimeout(() => setCardActions(card, card.dataset.name), 1600); }
    }
}

async function installModel(name, card) {
    const lang = state.language || 'fr';
    const actions = card.querySelector('.cat-actions');
    const prog = card.querySelector('.cat-progress');
    const pfill = card.querySelector('.pfill');
    const ptext = card.querySelector('.ptext');
    actions.innerHTML = ''; // hide Install while downloading
    prog.style.display = 'block';
    pfill.style.width = '0%';
    ptext.textContent = lang === 'en' ? 'Starting…' : 'Démarrage…';

    // Red Cancel button under the bar.
    const controller = new AbortController();
    prog.querySelectorAll('.cat-cancel').forEach(b => b.remove());
    const cancel = document.createElement('button');
    cancel.className = 'cat-cancel'; cancel.type = 'button';
    cancel.textContent = lang === 'en' ? 'Cancel' : 'Annuler';
    cancel.addEventListener('click', () => controller.abort());
    prog.appendChild(cancel);

    try {
        const url = encodeURIComponent(state.config.ollamaUrl || 'http://127.0.0.1:11434');
        const res = await fetch(`/api/ollama-pull?name=${encodeURIComponent(name)}&url=${url}`, { signal: controller.signal });
        if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const lines = buf.split('\n'); buf = lines.pop();
            for (const line of lines) {
                if (!line.trim()) continue;
                let o; try { o = JSON.parse(line); } catch { continue; }
                if (o.error) throw new Error(o.error);
                if (o.total) {
                    const pct = Math.round((o.completed || 0) / o.total * 100);
                    pfill.style.width = pct + '%';
                    ptext.textContent = `${o.status || ''} ${pct}%`;
                } else if (o.status) {
                    ptext.textContent = o.status;
                }
            }
        }
        addOllamaModel(name);
        _installedModels.add(normName(name));
        cancel.remove();
        prog.style.display = 'none';
        setCardActions(card, name);
    } catch (e) {
        cancel.remove();
        prog.style.display = 'none';
        pfill.style.width = '0%';
        if (!(e && e.name === 'AbortError')) {
            ptext.textContent = (lang === 'en' ? 'Error: ' : 'Erreur : ') + e.message;
        }
        setCardActions(card, name); // back to Install
    }
}

async function uninstallModel(name, card) {
    const lang = state.language || 'fr';
    const ok = await customConfirm(name, {
        title: lang === 'en' ? 'Uninstall this model?' : 'Désinstaller ce modèle ?',
        okText: lang === 'en' ? 'Uninstall' : 'Désinstaller',
        danger: true
    });
    if (!ok) return;
    const un = card.querySelector('.cat-uninstall');
    if (un) { un.disabled = true; un.textContent = lang === 'en' ? 'Removing…' : 'Suppression…'; }
    try {
        // Find the exact installed name (case + quant tag) so /api/delete matches.
        await refreshInstalled();
        const targets = new Set();
        const wanted = name.toLowerCase();
        for (const m of _installedModels) {
            const ml = m.toLowerCase();
            if (ml === wanted || ml === normName(name).toLowerCase()) targets.add(m);
            // HF model: same repo, any quant tag.
            else if (wanted.startsWith('hf.co/') && ml.startsWith(wanted.split(':')[0].toLowerCase() + ':')) targets.add(m);
        }
        if (!targets.size) targets.add(name); // fallback
        let lastErr = null;
        for (const t of targets) {
            const res = await fetch('/api/ollama-delete', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: t, url: state.config.ollamaUrl || 'http://127.0.0.1:11434' })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.error) lastErr = data.error || ('HTTP ' + res.status);
            else _installedModels.delete(t);
        }
        await refreshInstalled();
        const installedLower = new Set(Array.from(_installedModels).map(m => m.toLowerCase()));
        const remaining = Array.from(targets).filter(t => installedLower.has(t.toLowerCase()) || installedLower.has(normName(t).toLowerCase()));
        if (lastErr && remaining.length) throw new Error(lastErr);
        const targetLower = new Set(Array.from(targets).map(t => t.toLowerCase()));
        const base = name.toLowerCase().split(':')[0];
        state.config.ollamaModels = (state.config.ollamaModels || []).filter(m => {
            const ml = m.toLowerCase();
            const nl = normName(m).toLowerCase();
            return !targetLower.has(ml) && !targetLower.has(nl) && ml !== name.toLowerCase() && !ml.startsWith(base + ':');
        });
        saveState();
        renderOllamaModels();
        if (modelSelect.value === 'local') updateSubmodelDropdown();
        refreshOllamaAgentSelect();
        setCardActions(card, name);
        if (!$('#catalog-pane-installed')?.classList.contains('hidden')) renderInstalledCatalog();
    } catch (e) {
        if (un) { un.disabled = false; un.textContent = (lang === 'en' ? 'Error' : 'Erreur'); setTimeout(() => setCardActions(card, name), 1800); }
    }
}

// Catalog modal open/close + tabs + unified search.
function updateCatalogChrome() {
    const lang = state.language || 'fr';
    const title = $('#catalog-title');
    if (title) {
        title.textContent = catalogInstallTarget === 'gguf'
            ? (lang === 'en' ? 'Local GGUF models to install' : 'Modeles GGUF locaux a installer')
            : (lang === 'en' ? 'Ollama models to install' : 'Modeles Ollama a installer');
    }
    $$('.catalog-target').forEach(btn => btn.classList.toggle('active', btn.dataset.target === catalogInstallTarget));
}

const catalogBtn = $('#catalog-btn');
if (catalogBtn) catalogBtn.addEventListener('click', async () => {
    $('#catalog-modal').classList.add('active');
    catalogInstallTarget = state.config.catalogTarget || 'gguf';
    updateCatalogChrome();
    await refreshCatalogInstalled();
    if (!$('#catalog-pane-installed')?.classList.contains('hidden')) renderInstalledCatalog();
    renderCatalog();
});
const closeCatalog = $('#close-catalog');
if (closeCatalog) closeCatalog.addEventListener('click', () => $('#catalog-modal').classList.remove('active'));
// Help / docs modal.
function renderHelp() {
    const list = $('#help-list'); if (!list) return;
    list.replaceChildren();
    (state.language === 'en' ? window.HELP_TOPICS_EN : window.HELP_TOPICS || []).forEach(t => {
        const det = document.createElement('details');
        det.className = 'help-item';
        const summary = document.createElement('summary');
        summary.textContent = t.q;
        const wrap = document.createElement('div');
        wrap.className = 'help-answer-wrap';
        const answer = document.createElement('div');
        answer.className = 'help-answer';
        answer.textContent = t.a;
        wrap.appendChild(answer);
        det.append(summary, wrap);
        summary.addEventListener('click', async event => {
            event.preventDefault();
            if (det.dataset.animating) return;
            const opening = !det.open;
            if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { det.open = opening; return; }
            det.dataset.animating = '1';
            if (opening) det.open = true;
            const height = wrap.scrollHeight;
            const animation = wrap.animate([
                { height: opening ? '0px' : `${height}px`, opacity: opening ? 0 : 1 },
                { height: opening ? `${height}px` : '0px', opacity: opening ? 1 : 0 }
            ], { duration: 240, easing: 'cubic-bezier(.22,1,.36,1)' });
            try { await animation.finished; } catch {}
            if (!opening) det.open = false;
            delete det.dataset.animating;
        });
        list.appendChild(det);
    });
}
const helpBtn = $('#help-btn');
if (helpBtn) helpBtn.addEventListener('click', () => { renderHelp(); $('#help-modal').classList.add('active'); });
const closeHelp = $('#close-help');
if (closeHelp) closeHelp.addEventListener('click', () => $('#help-modal').classList.remove('active'));
const helpModal = $('#help-modal');
if (helpModal) helpModal.addEventListener('click', e => { if (e.target.id === 'help-modal') helpModal.classList.remove('active'); });

const closeQuant = $('#close-quant');
if (closeQuant) closeQuant.addEventListener('click', () => $('#quant-modal').classList.remove('active'));
const quantModal = $('#quant-modal');
if (quantModal) quantModal.addEventListener('click', e => { if (e.target.id === 'quant-modal') quantModal.classList.remove('active'); });
const catalogModal = $('#catalog-modal');
if (catalogModal) catalogModal.addEventListener('click', e => { if (e.target.id === 'catalog-modal') catalogModal.classList.remove('active'); });

$$('.catalog-target').forEach(btn => btn.addEventListener('click', async () => {
    catalogInstallTarget = btn.dataset.target || 'gguf';
    state.config.catalogTarget = catalogInstallTarget;
    saveState();
    updateCatalogChrome();
    await refreshCatalogInstalled();
    $$('.catalog-tab').forEach(t => t.classList.toggle('active', t.dataset.cat === 'curated'));
    $('#catalog-pane-curated').classList.remove('hidden');
    $('#catalog-pane-hf').classList.add('hidden');
    $('#catalog-pane-installed').classList.add('hidden');
    applyCatalogSearch();
}));

const closeUpdate = $('#close-update-modal');
if (closeUpdate) closeUpdate.addEventListener('click', () => $('#update-modal').classList.remove('active'));
const cancelUpdate = $('#cancel-update-btn');
if (cancelUpdate) cancelUpdate.addEventListener('click', () => $('#update-modal').classList.remove('active'));
const updateModal = $('#update-modal');
if (updateModal) updateModal.addEventListener('click', e => { if (e.target.id === 'update-modal') updateModal.classList.remove('active'); });

$$('.catalog-tab').forEach(tab => tab.addEventListener('click', async () => {
    $$('.catalog-tab').forEach(t => t.classList.toggle('active', t === tab));
    const cat = tab.dataset.cat;
    $('#catalog-pane-curated').classList.toggle('hidden', cat !== 'curated');
    $('#catalog-pane-hf').classList.toggle('hidden', cat !== 'hf');
    $('#catalog-pane-installed').classList.toggle('hidden', cat !== 'installed');
    if (cat === 'installed') await refreshCatalogInstalled();
    applyCatalogSearch(); // apply current query to the newly active tab
}));

// One unified search bar drives both tabs (debounced).
const catalogSearch = $('#catalog-search-input');
let _searchTimer = null;
if (catalogSearch) catalogSearch.addEventListener('input', () => {
    clearTimeout(_searchTimer);
    const q = catalogSearch.value.trim();
    if (q.length === 1) return; // wait for 2+ chars (or empty)
    _searchTimer = setTimeout(applyCatalogSearch, 200);
});
if (catalogSearch) catalogSearch.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); clearTimeout(_searchTimer); applyCatalogSearch(); }
});

// ==========================================================
//  INIT
// ==========================================================
function migrateRetiredModelState() {
    const c = state.config;
    let changed = false;
    if (String(c.aiModel || '').startsWith('hermes:')) {
        const id = c.aiModel.slice(7).replace(/^nebius-token-factory$/, 'nebius');
        c.aiModel = window.compatProviders.some(p => p.id === id) ?`compat:${id}` : 'codex';
        changed = true;
    }
    if (String(c.aiSubmodel || '').startsWith('hermes:')) { c.aiSubmodel = c.aiSubmodel.slice(7); changed = true; }
    for (const key of ['hermesModelId', 'hermesThinking']) if (key in c) { delete c[key]; changed = true; }
    if (changed) saveState();
}

function restoreConfiguredModelSelection() {
    if (modelSelect) {
        const savedSubmodel = state.config.aiSubmodel;
        modelSelect.value = state.config.aiModel || 'codex';
        if (!modelSelect.value) modelSelect.value = 'codex';
        modelSelect.dispatchEvent(new Event('change'));
        if (savedSubmodel && Array.from(submodelSelect.options).some(opt => opt.value === savedSubmodel)) {
            submodelSelect.value = savedSubmodel;
        } else {
            // Default to newest submodel (first in the list) if saved one not found
            const subs = SUBMODELS[modelSelect.value] || [];
            if (subs.length) {
                submodelSelect.value = subs[0]; // newest = first
            }
        }
        submodelSelect.dispatchEvent(new Event('change'));
        if (typeof createCustomSelect === 'function') {
            createCustomSelect('ai-model');
            createCustomSelect('ai-submodel');
        }
    }
}

document.addEventListener('DOMContentLoaded', async () => {
    loadState();

    // Apply saved appearance (theme / density / font) before anything renders.
    if (typeof applyAppearance === 'function') applyAppearance();
    // Restore the default reasoning effort preference.
    if (typeof state.config.defaultReasoning === 'number') state.reasoningLevel = state.config.defaultReasoning;

    // UI Init
    renderTabs();
    if (state.activeFile) {
        if (!state.openFiles[state.activeFile]) {
            state.activeFile = null;
        } else {
            textarea.value = state.openFiles[state.activeFile].content || '';
            updateGutter(textarea.value);
            renderTabs();
        }
    }
    
    // Auth is handled in-page via the overlay in index.html.
    await checkAuthAndInit();
    // The app (or the login overlay) is on screen: let the launch splash go.
    window.dispatchEvent(new Event('zaalis:ready'));
    fetch('/api/browser/language', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({language:state.language}) }).catch(() => {});

    // Tools & Settings Initialization
    if (typeof initAgentModelDropdowns === 'function') initAgentModelDropdowns();
    window.refreshAgentCatalog?.();
    // Make sure the preferred default agent is enabled in Agents mode.
    if (state.config.defaultAgentModel) {
        const defAgent = document.querySelector(`.agent-check[data-agent="${state.config.defaultAgentModel}"]`);
        if (defAgent) defAgent.checked = true;
    }
    // Curseur d'effort de reflexion : on installe les events maintenant,
    // la compatibilite est evaluee plus bas une fois le modele restaure.
    if (typeof initReasoningSlider === 'function') initReasoningSlider();
    if (typeof updateLanguage === 'function') updateLanguage();

    // Restore Ollama URL in settings modal
    const _set = (sel, val) => { const el = $(sel); if (el) el.value = val; };
    // Maintenant que le modele est restaure : evaluer la compatibilite de
    // l'effort de reflexion et la disponibilite des pieces jointes.
    if (typeof checkReasoningCompatibility === 'function') checkReasoningCompatibility();
    window.ZaalisWorkspace?.refreshCapabilities(true);
    if (typeof updateAttachAvailability === 'function') updateAttachAvailability();
    _set('#ollama-url', state.config.ollamaUrl || 'http://127.0.0.1:11434');
    _set('#settings-lang-select', state.language || 'fr');
    _set('#gguf-variant-select', state.config.ggufVariant || '');
    _set('#profile-pseudo', state.profile?.pseudo || uiText('Utilisateur'));

    if (typeof updateProfileUI === 'function') updateProfileUI();
    window.ZaalisWelcome?.render();
    if (typeof renderHistory === 'function') renderHistory();

    // Polling Ollama models in background
    if (typeof syncOllamaModels === 'function') {
        setTimeout(syncOllamaModels, 1000);
        setInterval(syncOllamaModels, 30000);
    }

    // Local model loader (LM Studio style) in the top bar.
    if (typeof initModelLoader === 'function') initModelLoader();

    // Check for app updates on GitHub (only if the user kept auto-check on).
    if (state.config.autoCheckUpdates !== false) setTimeout(checkForUpdates, 3000);
});

// Restore language settings and select binding
function setLanguage(lang) {
    state.language = lang || 'fr';
    fetch('/api/browser/language', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({language:state.language}) }).catch(() => {});
    saveState();
    const topLang = $('#lang-select');
    const settingsLang = $('#settings-lang-select');
    if (topLang) topLang.value = state.language;
    if (settingsLang) settingsLang.value = state.language;
    updateLanguage();
    window.ZaalisWelcome?.render();
    window.ZaalisWorkspace?.refresh();
    window.ZaalisWorkspace?.refreshCapabilities();
    const activeSection = document.querySelector('.settings-nav-item.active')?.dataset.settingsSection;
    if (activeSection) setSettingsSection(activeSection);
    document.dispatchEvent(new CustomEvent('zaalis-language-changed'));
    renderCompatKeyFields();
    loadAccountSubscriptions();
    loadBlenderStatus();
    loadAllDccStatus();
    loadOpaleStatus();
    if (typeof updateCatalogChrome === 'function') updateCatalogChrome();
    if (typeof loadGgufModels === 'function') loadGgufModels();
    if (typeof renderHistory === 'function') renderHistory(); // refresh "Aucun projet" label
}
const langSelect = $('#lang-select');
if (langSelect) {
    langSelect.value = state.language || 'fr';
    langSelect.addEventListener('change', () => {
        setLanguage(langSelect.value);
    });
}
const settingsLangSelect = $('#settings-lang-select');
if (settingsLangSelect) {
    settingsLangSelect.value = state.language || 'fr';
    settingsLangSelect.addEventListener('change', () => setLanguage(settingsLangSelect.value));
}
updateLanguage();

renderHistory();

// ==========================================================
//  LOCAL MODEL LOADER (LM Studio style) — top bar
// ==========================================================
// Holds the installed GGUF files with their byte sizes (from /api/gguf-models)
// so the loader list can show "Qwen2.5-Coder-7B · 4.4 GB".
let _loaderModels = [];      // [{ name, size }]
let _loaderLoaded = null;    // currently loaded .gguf filename, or null
let _loaderBusy = false;     // a load request is in flight

function _fmtBytes(n) {
    if (!n) return '';
    if (n >= 1e9) return (n / 1e9).toFixed(1) + ' GB';
    if (n >= 1e6) return Math.round(n / 1e6) + ' MB';
    return Math.round(n / 1e3) + ' KB';
}
// 8192 -> "8K", 131072 -> "128K", 1024 -> "1K"
function _fmtCtx(n) {
    n = parseInt(n, 10) || 0;
    if (n >= 1024 && n % 1024 === 0) return (n / 1024) + 'K';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(n);
}
function _ggufPretty(name) { return String(name || '').replace(/\.gguf$/i, ''); }

// Reflect the loaded/empty state on the top-bar button.
function updateLoaderButton() {
    const wrap = $('#model-loader');
    const label = $('#model-loader-label');
    const badge = $('#model-loader-badge');
    const eject = $('#model-loader-eject');
    if (!wrap || !label) return;
    const lang = state.language || 'fr';
    if (_loaderLoaded) {
        wrap.classList.add('loaded');
        label.textContent = _ggufPretty(_loaderLoaded);
        if (badge) {
            badge.textContent = _fmtCtx(state.config.ggufCtx) + (lang === 'en' ? ' ctx' : ' ctx');
            badge.classList.remove('hidden');
        }
        if (eject) eject.classList.remove('hidden');
    } else {
        wrap.classList.remove('loaded');
        label.textContent = (TRANSLATIONS[lang] && TRANSLATIONS[lang]['loader-empty']) || uiText('Charger un modèle');
        if (badge) badge.classList.add('hidden');
        if (eject) eject.classList.add('hidden');
    }
}

// Build the model list inside the dropdown.
function renderModelLoaderList() {
    const box = $('#ml-model-list');
    if (!box) return;
    const lang = state.language || 'fr';
    box.innerHTML = '';
    if (!_loaderModels.length) {
        box.innerHTML = `<div class="ml-empty">${lang === 'en'
            ? 'No local model installed yet.<br>Download one to get started.'
            : 'Aucun modèle local installé.<br>Téléchargez-en un pour commencer.'}</div>`;
        return;
    }
    _loaderModels.forEach(m => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'ml-item' + (m.name === _loaderLoaded ? ' current' : '');
        const meta = _fmtBytes(m.size);
        item.innerHTML = `
            <span class="ml-item-icon"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v2M15 2v2M9 20v2M15 20v2M2 9h2M2 15h2M20 9h2M20 15h2"/></svg></span>
            <span class="ml-item-info">
                <span class="ml-item-name"></span>
                ${meta ? `<span class="ml-item-meta">${meta}</span>` : ''}
            </span>
            ${m.name === _loaderLoaded ? `<span class="ml-item-tag">${lang === 'en' ? 'LOADED' : 'CHARGÉ'}</span>` : ''}`;
        item.querySelector('.ml-item-name').textContent = _ggufPretty(m.name);
        item.title = m.name;
        item.addEventListener('click', () => openLoaderConfig(m.name));
        box.appendChild(item);
    });
}

// Called by loadGgufModels() with the raw /api/gguf-models payload.
function syncModelLoader(data) {
    if (data && Array.isArray(data.models)) _loaderModels = data.models;
    _loaderLoaded = (data && data.running && data.current) ? data.current : null;
    renderModelLoaderList();
    updateLoaderButton();
}

// Switch to the config pane and prefill controls for `name`.
function openLoaderConfig(name) {
    const panel = $('#model-loader');
    if (!panel) return;
    panel.dataset.selected = name;
    const nameEl = $('#ml-config-name');
    if (nameEl) nameEl.textContent = _ggufPretty(name);

    const ctx = clampGgufCtx(state.config.ggufCtx);
    const slider = $('#ml-ctx-slider'), num = $('#ml-ctx-num'), hint = $('#ml-ctx-hint');
    if (slider) slider.value = ctx;
    if (num) num.value = ctx;
    if (hint) hint.textContent = _fmtCtx(ctx);
    const gpu = $('#ml-gpu-select'); if (gpu) gpu.value = state.config.ggufGpuLayers || '';
    const variant = $('#ml-variant-select'); if (variant) variant.value = state.config.ggufVariant || '';

    // Activate the config tab.
    $$('.ml-tab').forEach(t => t.classList.toggle('active', t.dataset.mlTab === 'config'));
    $$('.ml-pane').forEach(p => p.classList.toggle('active', p.dataset.mlPane === 'config'));
    resetLoadButton();
}

function resetLoadButton() {
    const btn = $('#ml-load-btn');
    const prog = $('#ml-progress'), fill = $('#ml-progress-fill');
    if (btn) { btn.classList.remove('loading'); btn.disabled = false; btn.textContent = (TRANSLATIONS[state.language || 'fr'] || {})['loader-load'] || uiText('Charger le modèle'); }
    if (prog) prog.classList.add('hidden');
    if (fill) fill.style.width = '0%';
}

// Read + clamp the context input/slider and keep both in sync.
function _syncCtx(fromSlider) {
    const slider = $('#ml-ctx-slider'), num = $('#ml-ctx-num'), hint = $('#ml-ctx-hint');
    if (!slider || !num) return;
    let v = clampGgufCtx(fromSlider ? slider.value : num.value);
    slider.value = v;
    if (fromSlider || document.activeElement !== num) num.value = v;
    if (hint) hint.textContent = _fmtCtx(v);
}

// Load the selected model into memory (streams progress).
async function loadLoaderModel() {
    if (_loaderBusy) return;
    const panel = $('#model-loader');
    const name = panel && panel.dataset.selected;
    if (!name) return;
    const lang = state.language || 'fr';
    const ctx = clampGgufCtx($('#ml-ctx-num').value);
    const gpuLayers = $('#ml-gpu-select') ? $('#ml-gpu-select').value : '';
    const variant = $('#ml-variant-select') ? $('#ml-variant-select').value : '';

    // Persist the chosen options so the chat path reuses the same engine state.
    state.config.ggufCtx = ctx;
    state.config.ggufGpuLayers = gpuLayers;
    state.config.ggufVariant = variant;
    saveState();
    await syncSharedHardwareConfig();
    const ggufCtxInput = $('#gguf-ctx-input'); if (ggufCtxInput) ggufCtxInput.value = ctx;

    const btn = $('#ml-load-btn'), prog = $('#ml-progress'), fill = $('#ml-progress-fill');
    _loaderBusy = true;
    if (btn) { btn.classList.add('loading'); btn.disabled = true; btn.textContent = lang === 'en' ? 'Loading…' : 'Chargement…'; }
    if (prog) prog.classList.remove('hidden');
    if (fill) { fill.style.width = '8%'; }
    // Indeterminate creep while the engine boots (caps below 90%).
    let creep = 8;
    const creepTimer = setInterval(() => { creep = Math.min(88, creep + 4); if (fill) fill.style.width = creep + '%'; }, 700);

    try {
        const res = await fetch('/api/gguf-load', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, ctx, gpuLayers, variant })
        });
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '', ok = false, errMsg = '';
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const lines = buf.split('\n'); buf = lines.pop();
            for (const line of lines) {
                if (!line.trim()) continue;
                let o; try { o = JSON.parse(line); } catch { continue; }
                if (o.status === 'ready') ok = true;
                else if (o.status === 'error') errMsg = o.error || 'load failed';
            }
        }
        clearInterval(creepTimer);
        if (!ok) throw new Error(errMsg || (lang === 'en' ? 'The engine did not start.' : "Le moteur n'a pas démarré."));

        if (fill) fill.style.width = '100%';
        _loaderLoaded = name;

        // Make the loaded model the active chat model.
        state.config.aiModel = 'gguf';
        state.config.aiSubmodel = name;
        saveState();
        if (modelSelect) {
            modelSelect.value = 'gguf';
            if (typeof updateSubmodelDropdown === 'function') updateSubmodelDropdown();
            if (submodelSelect) submodelSelect.value = name;
            if (typeof createCustomSelect === 'function') { createCustomSelect('ai-model'); createCustomSelect('ai-submodel'); }
            if (typeof applyModelColor === 'function') applyModelColor();
            if (typeof checkReasoningCompatibility === 'function') checkReasoningCompatibility();
            if (typeof updateTokenMeter === 'function') updateTokenMeter();
        }
        updateLoaderButton();
        renderModelLoaderList();
        closeModelLoader();
        showToast(lang === 'en' ? 'Model loaded' : 'Modèle chargé',
            `${_ggufPretty(name)} • ${_fmtCtx(ctx)} ${lang === 'en' ? 'context' : 'de contexte'}`,
            { icon: '✓', duration: 5000 });
    } catch (e) {
        clearInterval(creepTimer);
        showToast(lang === 'en' ? 'Load failed' : 'Chargement impossible', e.message || String(e), { icon: '!' });
    } finally {
        _loaderBusy = false;
        resetLoadButton();
    }
}

// Eject (unload) the model currently in memory.
async function ejectLoaderModel() {
    const lang = state.language || 'fr';
    try {
        const res = await fetch('/api/gguf-unload', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || ('HTTP ' + res.status));
        _loaderLoaded = null;
        updateLoaderButton();
        renderModelLoaderList();
        showToast(lang === 'en' ? 'Model ejected' : 'Modèle déchargé',
            lang === 'en' ? 'Memory has been freed.' : 'La mémoire a été libérée.',
            { icon: '⏏', duration: 4000 });
    } catch (e) {
        showToast(lang === 'en' ? 'Eject failed' : 'Déchargement impossible', e.message || String(e), { icon: '!' });
    }
}

function openModelLoader() {
    const wrap = $('#model-loader');
    if (!wrap) return;
    wrap.classList.add('open');
    // Always open on the model list first.
    $$('.ml-tab').forEach(t => t.classList.toggle('active', t.dataset.mlTab === 'select'));
    $$('.ml-pane').forEach(p => p.classList.toggle('active', p.dataset.mlPane === 'select'));
    if (typeof loadGgufModels === 'function') loadGgufModels();
    renderModelLoaderList();
}
function closeModelLoader() {
    const wrap = $('#model-loader');
    if (wrap) wrap.classList.remove('open');
}

function initModelLoader() {
    const wrap = $('#model-loader');
    if (!wrap) return;
    const btn = $('#model-loader-btn');
    const eject = $('#model-loader-eject');

    if (btn) btn.addEventListener('click', (e) => {
        // The eject button lives inside the main button — ignore its clicks here.
        if (e.target.closest('#model-loader-eject')) return;
        wrap.classList.contains('open') ? closeModelLoader() : openModelLoader();
    });
    if (eject) eject.addEventListener('click', (e) => { e.stopPropagation(); ejectLoaderModel(); });

    $$('.ml-tab').forEach(tab => tab.addEventListener('click', () => {
        const t = tab.dataset.mlTab;
        // Config tab only makes sense once a model is picked.
        if (t === 'config' && !wrap.dataset.selected) return;
        $$('.ml-tab').forEach(x => x.classList.toggle('active', x === tab));
        $$('.ml-pane').forEach(p => p.classList.toggle('active', p.dataset.mlPane === t));
    }));

    const back = $('#ml-config-back');
    if (back) back.addEventListener('click', () => {
        $$('.ml-tab').forEach(t => t.classList.toggle('active', t.dataset.mlTab === 'select'));
        $$('.ml-pane').forEach(p => p.classList.toggle('active', p.dataset.mlPane === 'select'));
    });

    const slider = $('#ml-ctx-slider'), num = $('#ml-ctx-num');
    if (slider) slider.addEventListener('input', () => _syncCtx(true));
    if (num) {
        num.addEventListener('input', () => { const slider2 = $('#ml-ctx-slider'); const v = parseInt(num.value, 10); if (slider2 && Number.isFinite(v)) slider2.value = Math.max(512, Math.min(131072, v)); const hint = $('#ml-ctx-hint'); if (hint && Number.isFinite(v)) hint.textContent = _fmtCtx(Math.max(512, Math.min(131072, v))); });
        num.addEventListener('change', () => _syncCtx(false));
        num.addEventListener('blur', () => _syncCtx(false));
    }

    const loadBtn = $('#ml-load-btn');
    if (loadBtn) loadBtn.addEventListener('click', loadLoaderModel);

    const getModels = $('#ml-get-models');
    if (getModels) getModels.addEventListener('click', () => {
        closeModelLoader();
        const cat = $('#catalog-btn'); if (cat) cat.click();
    });

    // Close when clicking outside the loader.
    document.addEventListener('click', (e) => {
        if (wrap.classList.contains('open') && !e.target.closest('#model-loader')) closeModelLoader();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModelLoader(); });

    updateLoaderButton();
}

// Gate the app behind authentication.
setupAuth();
