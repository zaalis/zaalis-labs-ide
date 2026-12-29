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
    } catch { /* unavailable: the previous state is kept */ }
});

// ----- Privacy: delete history / keys / full reset -----
async function clearLocalHistory() {
    try {
        await fetch('/api/conversations?kind=chat', { method: 'DELETE' });
        await fetch('/api/conversations?kind=agents', { method: 'DELETE' });
    } catch { /* already gone: nothing left to undo */ }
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
    } catch { /* unavailable: the previous state is kept */ }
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
    } catch { /* unavailable: the previous state is kept */ }
    try {
        localStorage.removeItem('zaalis-state');
        localStorage.removeItem('zaalis-recent');
    } catch { /* storage unavailable or damaged: defaults apply */ }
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
        try { await checkForUpdates(); } catch { /* unavailable: the previous state is kept */ }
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
    // Every member that uses Ollama follows the installed models, not only the first.
    $$('.agent-model-select[data-agent="local"]').forEach(sel => setAgentModelOptions(
        sel,
        list,
        s => /^hf\.co\//i.test(s) ? prettyModelLabel(s) : s,
        state.language === 'en' ? 'No Ollama model' : 'Aucun modele Ollama'
    ));
}
function refreshGgufAgentSelect() {
    $$('.agent-model-select[data-agent="gguf"]').forEach(sel => setAgentModelOptions(
        sel,
        state.config.ggufModels || [],
        s => String(s || '').replace(/\.gguf$/i, ''),
        (TRANSLATIONS[state.language || 'fr'] && TRANSLATIONS[state.language || 'fr']['gguf-agent-empty']) || uiText('Aucun modele GGUF installe')
    ));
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
        if (data.offline) throw new Error(data.error);
        const found = (data.models || []);
        if (found.length) { found.forEach(addOllamaModel); olDetect.textContent = (lang === 'en' ? 'Found ' : 'Trouvés : ') + found.length; }
        else olDetect.textContent = lang === 'en' ? 'No model found' : 'Aucun modèle trouvé';
    } catch {
        olDetect.textContent = lang === 'en' ? 'Ollama unreachable' : 'Ollama injoignable';
    }
    setTimeout(() => { olDetect.innerHTML = original; }, 2200);
});

// Models really present in Ollama, kept up to date by the catalogue window.
let _installedModels = new Set();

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
    } catch { /* unavailable: the previous state is kept */ }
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
    } catch { /* unavailable: the previous state is kept */ }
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

