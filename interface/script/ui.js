//  DOM REFS (must be before INIT)
// ==========================================================
const modelSelect = $('#ai-model');
const submodelSelect = $('#ai-submodel');

// Provider names are plain text in the theme colour: per-vendor colours made
// the list hard to read.
function applyModelColor() {
    modelSelect.style.color = '';
}

// Short provider name for message labels: "Codex (OpenAI)" -> "Codex",
// "Qwen Cloud (Alibaba)" -> "Qwen Cloud".
function providerShortLabel(option) {
    // Without the state shown in the list (« · vérification… »).
    const text = option ? String(option.textContent || '').split(' · ')[0] : '';
    if (option && String(option.value || '').startsWith('compat:')) return text.replace(/\s*\(.*\)\s*$/, '') || text;
    return text.split(' ')[0];
}

// Pretty short name for the dropdown (full tag stays in the option's value).
// ex: "hf.co/Qwen/Qwen2.5-Coder-7B-Instruct-GGUF:Q4_K_M" -> "Qwen2.5-Coder-7B (Q4_K_M)"
function prettyModelLabel(full) {
    if (!full) return '';
    let s = String(full);
    // Strip the hf.co/ prefix and the owner part.
    s = s.replace(/^hf\.co\//i, '');
    const colon = s.lastIndexOf(':');
    let quant = '';
    if (colon > -1) {
        const tag = s.slice(colon + 1);
        if (/^(Q\d|IQ\d|BF16|F16|F32)/i.test(tag)) { quant = tag; s = s.slice(0, colon); }
    }
    // Drop the owner ("Qwen/..." -> "..."), then strip noisy suffixes.
    if (s.includes('/')) s = s.split('/').slice(1).join('/');
    s = s.replace(/-?GGUF$/i, '').replace(/-?Instruct$/i, '');
    return quant ? `${s} (${quant})` : s;
}
// Submodel list per provider. Ollama + GGUF use the user's installed models.
// OpenAI-compatible providers: the provider's live /models list once fetched
// (with the user's own key, from this PC), otherwise the starter list, plus
// any model ID the user typed in the dropdown search.
const compatLiveModels = new Map();
const compatLabels = new Map();
const compatModelFetches = new Map();
const compatExpiry = new Map();
function compatModelsFor(id) {
    const provider = (window.compatProviders || []).find(p => p.id === id);
    const base = compatLiveModels.get(id) || provider?.models || [];
    if (id === 'antigravity') return provider?.configured ? provider.models : [];
    if (id === 'claude-code' || id === 'chatgpt') return compatLiveModels.get(id) || [];
    const custom = (state.config.compatCustomModels || {})[id] || [];
    return [...new Set([...base, ...custom])];
}
function fetchCompatModels(id) {
    if (compatExpiry.get(id) > Date.now() || compatModelFetches.has(id)) return;
    const request = fetch(`/api/compat/models?provider=${encodeURIComponent(id)}`)
        .then(response => response.ok ? response.json() : null)
        .then(data => {
            if (!data || !Array.isArray(data.models)) return;
            if (compatModelFetches.get(id) !== request) return;
            compatExpiry.set(id, Date.now() + (data.live ? 600000 : 15000));
            compatLiveModels.set(id, data.models);
            compatLabels.set(id, data.labels || {});
            // Rebuild only if the provider is still selected; the current
            // choice is kept when it still exists.
            if (modelSelect.value === `compat:${id}`) {
                updateSubmodelDropdown();
                window.ZaalisWorkspace?.refreshCapabilities(true);
            }
            window.refreshAgentCatalog?.();
        })
        .catch(() => {})
        .finally(() => { if (compatModelFetches.get(id) === request) compatModelFetches.delete(id); });
    compatModelFetches.set(id, request);
}
function rememberCompatModel(model, submodel) {
    if (!model.startsWith('compat:') || !submodel) return;
    const id = model.slice(7);
    const provider = (window.compatProviders || []).find(p => p.id === id);
    const known = compatLiveModels.get(id) || provider?.models || [];
    if (known.includes(submodel)) return;
    state.config.compatCustomModels = state.config.compatCustomModels || {};
    const list = state.config.compatCustomModels[id] || [];
    if (!list.includes(submodel)) state.config.compatCustomModels[id] = [...list, submodel].slice(-20);
}
function submodelsFor(model) {
    if (model.startsWith('compat:')) return compatModelsFor(model.slice(7));
    if (model === 'local') return (state.config.ollamaModels && state.config.ollamaModels.length) ? state.config.ollamaModels : SUBMODELS.local;
    if (model === 'gguf') return state.config.ggufModels || [];
    return SUBMODELS[model] || [];
}
function submodelLabelFor(model, s) {
    if (model === 'compat:antigravity') {
        const provider = (window.compatProviders || []).find(p => p.id === 'antigravity');
        return provider?.antigravity?.models?.find(row => row.slug === s)?.displayName || s;
    }
    if (model.startsWith('compat:')) return compatLabels.get(model.slice(7))?.[s] || modelLabel(s);
    if (model === 'gguf') return s.replace(/\.gguf$/i, '');
    if (model === 'local') return /^hf\.co\//i.test(s) ? prettyModelLabel(s) : s;
    return modelLabel(s);
}
// The model saved from the last session, while its provider's list is still
// loading: selected as soon as it appears, dropped when the user picks another.
let wantedSubmodel = null;
function updateSubmodelDropdown() {
    const model = modelSelect.value;
    const subs = submodelsFor(model);
    let previous = submodelSelect.value || state.config.aiSubmodel;
    if (wantedSubmodel?.model === model && subs.includes(wantedSubmodel.submodel)) {
        previous = state.config.aiSubmodel = wantedSubmodel.submodel;
        wantedSubmodel = null;
        saveState();
    }
    submodelSelect.innerHTML = '';
    subs.forEach(s => {
        const opt = document.createElement('option');
        opt.value = s;
        opt.textContent = submodelLabelFor(model, s);
        opt.title = s;
        submodelSelect.appendChild(opt);
    });
    if (subs.includes(previous)) submodelSelect.value = previous;
    if (model === 'gguf' && !subs.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = state.language === 'en' ? 'No GGUF model installed' : 'Aucun modèle GGUF installé';
        submodelSelect.appendChild(option);
    }
    const compat = model.startsWith('compat:');
    // Any model ID can be typed in the dropdown search for these providers.
    const subscription = ['compat:chatgpt', 'compat:claude-code', 'compat:antigravity'].includes(model);
    submodelSelect.dataset.allowCustom = compat && !subscription ? '1' : '';
    if (compat) {
        const kept = wantedSubmodel?.model === model ? wantedSubmodel.submodel : previous === state.config.aiSubmodel && state.config.aiModel === model ? previous : '';
        if (!subs.length && subscription && kept) {
            // The list is not read yet: the last model used is still the one sent.
            const option = document.createElement('option');
            option.value = kept;
            option.textContent = submodelLabelFor(model, kept);
            submodelSelect.appendChild(option);
            submodelSelect.value = kept;
        } else if (!subs.length) {
            const option = document.createElement('option');
            option.value = '';
            option.textContent = subscription
                ? (state.language === 'en' ? 'No model available' : 'Aucun modèle disponible')
                : (state.language === 'en' ? 'Type a model ID…' : 'Saisir un ID de modèle…');
            submodelSelect.appendChild(option);
        }
        if (model !== 'compat:antigravity') fetchCompatModels(model.slice(7));
    }
    const install = $('#gguf-install-shortcut');
    if (install) install.hidden = model !== 'gguf' || subs.length > 0;
}
$('#gguf-install-shortcut')?.addEventListener('click', () => $('#catalog-btn')?.click());

// --- Lightweight toast notification (non-blocking, auto-dismiss) ---
function showToast(title, msg, opts = {}) {
    let stack = $('#toast-stack');
    if (!stack) {
        stack = document.createElement('div');
        stack.id = 'toast-stack';
        document.body.appendChild(stack);
    }
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.innerHTML = `
        <span class="toast-icon">${opts.icon || '⚠️'}</span>
        <div class="toast-body">
            <div class="toast-title"></div>
            <div class="toast-msg"></div>
        </div>
        <button class="toast-close" aria-label="close">&times;</button>`;
    toast.querySelector('.toast-title').textContent = title;
    toast.querySelector('.toast-msg').textContent = msg;
    stack.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('show'));
    let killed = false;
    const dismiss = () => {
        if (killed) return; killed = true;
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 250);
    };
    toast.querySelector('.toast-close').addEventListener('click', dismiss);
    setTimeout(dismiss, opts.duration || 8000);
}

// Parse the parameter count (in billions) from an Ollama model tag.
// "qwen3:8b" -> 8, "llama3.1:70b" -> 70, "gemma3:4b" -> 4, "llama3.2" -> null.
// Version numbers like the "3.2" in "llama3.2" are ignored (no trailing 'b').
function localModelSizeB(name) {
    if (!name) return null;
    const m = String(name).toLowerCase().match(/(\d+(?:\.\d+)?)\s*b(?![a-z0-9])/);
    return m ? parseFloat(m[1]) : null;
}

// Warn (once per model per session) that a small Ollama model may misbehave —
// e.g. fail to emit read/file blocks, hallucinate, or ignore instructions.
const warnedSmallModels = new Set();
function maybeWarnSmallLocalModel() {
    if (modelSelect.value !== 'local' && modelSelect.value !== 'gguf') return;
    const sub = submodelSelect.value;
    if (!sub || warnedSmallModels.has(sub)) return;
    const size = localModelSizeB(sub);
    const SMALL = 14; // below ~14B these local models become unreliable here
    if (size !== null && size >= SMALL) return; // big enough -> no warning
    warnedSmallModels.add(sub);
    const lang = state.language || 'fr';
    const pretty = (typeof prettyModelLabel === 'function' && /^hf\.co\//i.test(sub)) ? prettyModelLabel(sub) : sub;
    const title = TRANSLATIONS[lang]['ollama-small-title'] || uiText('Modèle local léger');
    const accurateTitle = modelSelect.value === 'gguf' ? (lang === 'en' ? 'Small GGUF model' : 'Petit modèle GGUF') : title;
    const tmpl = TRANSLATIONS[lang]['ollama-small-msg'] ||
        uiText('Le modèle « {model} » est petit. Il peut halluciner, ignorer des consignes (lecture/écriture de fichiers) ou bugger. Pour des résultats fiables, préférez un modèle ≥ 14B.');
    showToast(accurateTitle, tmpl.replace('{model}', pretty), { icon: '⚠️', duration: 9000 });
}

// `restored`: the saved choice put back at launch. It must survive a provider
// or a model list that is not known yet.
function applyModelChoice(restored = null) {
    const model = modelSelect.value;
    wantedSubmodel = null;
    updateSubmodelDropdown();
    const subs = submodelsFor(model);
    const kept = restored && restored.model === model && restored.submodel;
    if (kept && subs.includes(kept)) submodelSelect.value = kept;
    else if (subs.length) submodelSelect.value = subs[0]; // Newest model is first in the list
    if (!restored) {
        state.config.aiModel = model;
        state.config.aiSubmodel = submodelSelect.value;
        saveState();
    } else if (restored.submodel && submodelSelect.value !== kept) wantedSubmodel = restored;

    createCustomSelect('ai-submodel');
    
    checkReasoningCompatibility();
    updateAttachAvailability();
    applyModelColor();
    updateTokenMeter();
    maybeWarnSmallLocalModel();
}
modelSelect.addEventListener('change', () => applyModelChoice());
submodelSelect.addEventListener('change', () => {
    wantedSubmodel = null;
    // The user may choose a model while the list shows a stand-in provider.
    state.config.aiModel = modelSelect.value;
    state.config.aiSubmodel = submodelSelect.value;
    rememberCompatModel(modelSelect.value, submodelSelect.value);
    saveState();

    checkReasoningCompatibility();
    updateAttachAvailability();
    updateTokenMeter();
    maybeWarnSmallLocalModel();
});

// In agents mode the reasoning slider tracks the lead agent, so re-check it
// whenever the selection, roles, or sub-models of agents change.
document.addEventListener('change', event => {
    if (event.target.matches('.agent-check, .agent-role-select, .agent-model-select')) {
        checkReasoningCompatibility();
        updateAttachAvailability();
    }
});

// ==========================================================
//  PROJECT MANAGEMENT
// ==========================================================
const projectDropdown = $('#project-dropdown');

$('#project-btn').addEventListener('click', e => {
    e.stopPropagation();
    const willOpen = !projectDropdown.classList.contains('open');
    // Always re-render the recent list from localStorage when opening, so the
    // history shows up even when no project was auto-reopened at startup.
    if (willOpen) initRecentProjects();
    projectDropdown.classList.toggle('open');
});

document.addEventListener('click', () => {
    projectDropdown.classList.remove('open');
    $('#profile-popup').classList.remove('open');
    $('#sidebar-profile')?.setAttribute('aria-expanded', 'false');
});

$('#open-project-btn').addEventListener('click', async e => {
    e.stopPropagation();
    projectDropdown.classList.remove('open');
    const selected = await pickProjectFolder();
    if (selected) openProject(selected, true);
});

const noProjBtn = $('#no-project-btn');
if (noProjBtn) {
    noProjBtn.addEventListener('click', e => {
        e.stopPropagation();
        projectDropdown.classList.remove('open');
        clearProject();
    });
}

// Project modal. It is also the safe manual fallback when a native folder
// picker is not available on the current platform.
let projectPathModalResolve = null;
function closeProjectPathModal(value = null) {
    $('#project-modal').classList.remove('active');
    const resolve = projectPathModalResolve;
    projectPathModalResolve = null;
    if (resolve) resolve(value);
}
function promptProjectPath(initialPath = '') {
    const input = $('#project-path-input');
    input.value = initialPath;
    $('#project-modal').classList.add('active');
    input.focus();
    return new Promise(resolve => { projectPathModalResolve = resolve; });
}
async function pickProjectFolder(initialPath = '') {
    try {
        const res = await fetch('/api/pick-folder', { method: 'POST' });
        const data = await res.json();
        if (data && data.path) return data.path;
        if (data && data.cancelled) return null;
    } catch { /* unavailable: the previous state is kept */ }
    return promptProjectPath(initialPath);
}
$('#close-project-modal').addEventListener('click', () => closeProjectPathModal());
$('#cancel-project-btn').addEventListener('click', () => closeProjectPathModal());
$('#project-modal').addEventListener('click', e => { if (e.target.id === 'project-modal') closeProjectPathModal(); });
$('#confirm-project-btn').addEventListener('click', () => {
    const path = $('#project-path-input').value.trim();
    if (path) closeProjectPathModal(path);
});
$('#project-path-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') $('#confirm-project-btn').click();
});

let movedProjectPath = null;
function showMovedProjectPathModal(path) {
    movedProjectPath = path;
    const lang = state.language || 'fr';
    const title = $('#project-path-moved-title');
    const message = $('#project-path-moved-message');
    const update = $('#update-moved-project-btn');
    const remove = $('#delete-moved-project-btn');
    const later = $('#later-moved-project-btn');
    if (title) title.textContent = lang === 'en' ? 'Project folder not found' : 'Dossier du projet introuvable';
    if (message) message.textContent = lang === 'en'
        ? `The folder "${path}" can no longer be found: moved, renamed, or on a drive that is not plugged in. Choose its new location, or remove it from the recent list (no file is deleted).`
        : `Le dossier « ${path} » est introuvable : déplacé, renommé, ou sur un disque qui n’est pas branché. Choisissez son nouvel emplacement, ou retirez-le de la liste récente (aucun fichier n’est supprimé).`;
    if (update) update.textContent = lang === 'en' ? 'Choose the folder' : 'Choisir le dossier';
    if (remove) remove.textContent = lang === 'en' ? 'Remove from the list' : 'Retirer de la liste';
    if (later) later.textContent = lang === 'en' ? 'Later' : 'Plus tard';
    $('#project-path-moved-modal').classList.add('active');
    later?.focus();
}
for (const id of ['#close-moved-project-btn', '#later-moved-project-btn']) $(id)?.addEventListener('click', () => closeMovedProjectPathModal());
$('#project-path-moved-modal')?.addEventListener('click', e => { if (e.target.id === 'project-path-moved-modal') closeMovedProjectPathModal(); });
$('#project-path-moved-modal')?.addEventListener('keydown', e => { if (e.key === 'Escape') closeMovedProjectPathModal(); });
function closeMovedProjectPathModal() {
    $('#project-path-moved-modal').classList.remove('active');
    movedProjectPath = null;
}
async function projectPathStatus(rootPath) {
    try {
        const res = await fetch(`/api/files?root=${encodeURIComponent(rootPath)}`);
        if (res.ok) return 'available';
        return res.status === 404 ? 'missing' : 'unavailable';
    } catch {
        return 'unavailable';
    }
}
function replaceRecentProjectPath(previousPath, nextPath) {
    const previous = normalizeProjectPath(previousPath);
    const recent = getRecentProjects()
        .filter(path => normalizeProjectPath(path) !== previous && normalizeProjectPath(path) !== normalizeProjectPath(nextPath));
    recent.unshift(nextPath);
    localStorage.setItem('zaalis-recent', JSON.stringify(recent.slice(0, 8)));
    syncRecentProjects(recent.slice(0, 8));

    const project = String(nextPath).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || null;
    for (const kind of ['chat', 'agents']) {
        const store = kind === 'agents' ? 'agentConversations' : 'conversations';
        let changed = false;
        (state[store] || []).forEach(conversation => {
            if (normalizeProjectPath(conversation.projectPath) !== previous) return;
            conversation.projectPath = nextPath;
            conversation.project = project;
            changed = true;
        });
        if (changed && typeof persistChats === 'function') persistChats(kind);
    }
}
$('#update-moved-project-btn').addEventListener('click', async () => {
    const previousPath = movedProjectPath;
    if (!previousPath) return;
    const nextPath = await pickProjectFolder(previousPath);
    if (!nextPath) return;
    replaceRecentProjectPath(previousPath, nextPath);
    closeMovedProjectPathModal();
    await openProject(nextPath, true, { skipPathValidation: true, preserveConversation: true });
});
$('#delete-moved-project-btn').addEventListener('click', () => {
    const previousPath = movedProjectPath;
    closeMovedProjectPathModal();
    if (previousPath) removeRecentProject(previousPath);
});

function removeRecentProject(path) {
    let recent = getRecentProjects().filter(p => p !== path);
    localStorage.setItem('zaalis-recent', JSON.stringify(recent));
    syncRecentProjects(recent);
    initRecentProjects();
    if (state.projectRoot === path) {
        clearProject();
    }
}

function normalizeProjectPath(path) {
    return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function conversationsForProject(projectPath, folderName, kind) {
    const storeKey = kind === 'agents' ? 'agentConversations' : 'conversations';
    const normalizedPath = normalizeProjectPath(projectPath);
    return (state[storeKey] || [])
        .filter(c => {
            if (c.projectPath && normalizeProjectPath(c.projectPath) === normalizedPath) return true;
            return !c.projectPath && c.project === folderName;
        })
        .sort((a, b) => (parseInt(b.id, 10) || 0) - (parseInt(a.id, 10) || 0));
}

// A real menu keeps opening a chat separate from deleting it. Native details
// supports mouse, touch and keyboard without nesting buttons inside buttons.
function createConversationMenu(kind, conv) {
    const english = state.language === 'en';
    const menu = document.createElement('details');
    menu.className = 'conversation-menu';
    const trigger = document.createElement('summary');
    trigger.setAttribute('aria-label', (english ? 'Actions for ' : 'Actions pour ') + (conv.title || 'Conversation'));
    trigger.title = english ? 'Chat actions' : 'Actions du chat';
    trigger.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'conversation-menu-delete';
    remove.textContent = english ? 'Delete chat…' : uiText('Supprimer le chat…');
    remove.addEventListener('click', async event => {
        event.stopPropagation();
        menu.open = false;
        await deleteConversation(kind, conv.id);
    });
    menu.addEventListener('click', event => event.stopPropagation());
    menu.addEventListener('keydown', event => { if (event.key === 'Escape') { menu.open = false; trigger.focus(); } });
    menu.addEventListener('toggle', () => {
        if (menu.open) document.querySelectorAll('.conversation-menu[open]').forEach(other => { if (other !== menu) other.open = false; });
    });
    menu.append(trigger, remove);
    return menu;
}
document.addEventListener('click', event => {
    document.querySelectorAll('.conversation-menu[open]').forEach(menu => { if (!menu.contains(event.target)) menu.open = false; });
});

function initRecentProjects() {
    const recent = getRecentProjects();
    const container = $('#recent-projects');
    const lang = state.language || 'fr';
    if (recent.length === 0) {
        container.innerHTML = `<div class="dropdown-empty" data-i18n="no-recent-projects">${TRANSLATIONS[lang]['no-recent-projects']}</div>`;
        return;
    }
    container.innerHTML = '';
    recent.forEach(p => {
        const folderName = p.split(/[\\/]/).pop();
        
        // Row container
        const projectRow = document.createElement('div');
        projectRow.className = 'project-dropdown-row';
        projectRow.title = p;
        if (state.projectRoot === p) projectRow.classList.add('active');
        
        // Chevron button
        const chev = document.createElement('button');
        chev.className = 'proj-dropdown-chev-btn';
        chev.type = 'button';
        chev.innerHTML = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="proj-dropdown-chev"><polyline points="9 18 15 12 9 6"/></svg>`;
        
        // Project name button (opens project)
        const nameBtn = document.createElement('button');
        nameBtn.className = 'proj-dropdown-name-btn';
        nameBtn.type = 'button';
        nameBtn.innerHTML = `
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
            <span></span>
        `;
        nameBtn.querySelector('span').textContent = folderName;
        projectRow.addEventListener('click', e => {
            if (chev.contains(e.target) || pencilBtn.contains(e.target) || trashBtn.contains(e.target)) {
                return;
            }
            projectDropdown.classList.remove('open');
            openProject(p, true);
        });

        // Pencil button (Nouveau chat)
        const pencilBtn = document.createElement('button');
        pencilBtn.className = 'proj-dropdown-action-btn pencil';
        pencilBtn.type = 'button';
        pencilBtn.title = lang === 'en' ? 'New chat here' : 'Nouveau chat ici';
        pencilBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
        pencilBtn.addEventListener('click', async e => {
            e.stopPropagation();
            projectDropdown.classList.remove('open');
            await openProject(p, true); // direct project switches already start a fresh chat
        });

        // Trash button (Supprimer)
        const trashBtn = document.createElement('button');
        trashBtn.className = 'proj-dropdown-action-btn trash';
        trashBtn.type = 'button';
        trashBtn.title = lang === 'en' ? 'Delete project' : 'Supprimer le projet';
        trashBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`;
        trashBtn.addEventListener('click', async e => {
            e.stopPropagation();
            const ok = await customConfirm(`"${folderName}"`, {
                title: lang === 'en' ? 'Delete this project and its chats?' : 'Supprimer ce projet et ses conversations ?',
                okText: lang === 'en' ? 'Delete' : 'Supprimer',
                danger: true
            });
            if (!ok) return;
            if (typeof deleteProjectConversations === 'function' && !await deleteProjectConversations(p)) return;
            removeRecentProject(p);
        });

        projectRow.appendChild(chev);
        projectRow.appendChild(nameBtn);
        projectRow.appendChild(pencilBtn);
        projectRow.appendChild(trashBtn);
        container.appendChild(projectRow);

        // Nested chats list container
        const chatsContainer = document.createElement('div');
        chatsContainer.className = 'project-dropdown-chats';
        
        chatsContainer.style.display = 'block';
        chev.querySelector('.proj-dropdown-chev').classList.toggle('expanded', true);
        
        // Toggle chats list expand
        chev.addEventListener('click', e => {
            e.stopPropagation();
            const isCollapsed = chatsContainer.style.display === 'none';
            chatsContainer.style.display = isCollapsed ? 'block' : 'none';
            chev.querySelector('.proj-dropdown-chev').classList.toggle('expanded', isCollapsed);
        });

        // Load nested chats
        const kind = (typeof activeKind === 'function') ? activeKind() : 'chat';
        const projectConvs = conversationsForProject(p, folderName, kind);

        if (projectConvs.length === 0) {
            chatsContainer.innerHTML = `<div class="dropdown-chat-empty">${lang === 'fr' ? 'Aucune conversation' : 'No conversations'}</div>`;
        } else {
            projectConvs.forEach(conv => {
                const chatRow = document.createElement('button');
                chatRow.className = 'dropdown-chat-item';
                chatRow.type = 'button';
                const currentStoreKey = kind === 'agents' ? 'currentAgentConvId' : 'currentConvId';
                if (state[currentStoreKey] === conv.id) {
                    chatRow.classList.add('active');
                }
                chatRow.innerHTML = '<span></span>';
                chatRow.querySelector('span').textContent = conv.title;
                chatRow.addEventListener('click', e => {
                    e.stopPropagation();
                    projectDropdown.classList.remove('open');
                    openProject(p, false, { preserveConversation: true }).then(opened => {
                        if (opened && typeof loadConversation === 'function') loadConversation(kind, conv.id);
                    });
                });
                const wrapper = document.createElement('div');
                wrapper.className = 'ws-conversation-row';
                wrapper.append(chatRow, createConversationMenu(kind, conv));
                chatsContainer.appendChild(wrapper);
            });
        }
        container.appendChild(chatsContainer);
    });
}

async function openProject(rootPath, isNew, options = {}) {
    rootPath = String(rootPath || '').trim();
    if (!rootPath) return false;
    if (!options.skipPathValidation) {
        let status = await projectPathStatus(rootPath);
        // Busy for a moment (server restarting, disk waking up): ask once more.
        if (status === 'unavailable') {
            await new Promise(resolve => setTimeout(resolve, 1200));
            status = await projectPathStatus(rootPath);
        }
        if (status === 'missing' && options.atLaunch) {
            // Nothing blocks the launch: the IDE opens without a project, and
            // the folder stays in the recent list.
            if (normalizeProjectPath(state.projectRoot) === normalizeProjectPath(rootPath)) clearProject({ preserveConversation: true });
            showToast(state.language === 'en' ? 'Project folder not found' : 'Dossier du projet introuvable',
                state.language === 'en' ? `“${rootPath}” was not found: the IDE opened without a project. It stays in the recent projects.`
                    : `« ${rootPath} » est introuvable : l’IDE s’est ouvert sans projet. Il reste dans les projets récents.`, { icon: '!', duration: 12000 });
            return false;
        }
        if (status === 'missing') {
            showMovedProjectPathModal(rootPath);
            return false;
        }
        if (status === 'unavailable') {
            const lang = state.language || 'fr';
            showToast(lang === 'en' ? 'Project unavailable' : 'Projet indisponible',
                lang === 'en' ? 'The folder could not be checked. Please try again.' : 'Le dossier n’a pas pu être vérifié. Réessayez.',
                { icon: '!' });
            return false;
        }
    }
    const switchingProject = normalizeProjectPath(state.projectRoot) !== normalizeProjectPath(rootPath);
    if (switchingProject) window.dispatchEvent(new Event('zaalis-conversation-change'));

    state.projectRoot = rootPath;
    if (isNew) addRecentProject(rootPath);

    // Switching to a DIFFERENT project must drop the previous project's open
    // tabs/editor and force the AI context (project tree) to be re-injected on
    // the next message — otherwise the assistant keeps reasoning about the old
    // project. We mark the context dirty via lastContextRoot (read in sendChat).
    if (switchingProject) {
        state.openFiles = {};
        state.activeFile = null;
        if (typeof textarea !== 'undefined' && textarea) textarea.value = '';
        if (typeof renderTabs === 'function') renderTabs();
    }
    state.lastContextRoot = null; // re-inject project context for this root

    saveState();
    const nameEl = $('#project-name');
    // Retire le data-i18n : sinon updateLanguage() (changement de langue) réécrit
    // l'étiquette à « Aucun projet » alors qu'un projet est bien ouvert.
    nameEl.removeAttribute('data-i18n');
    nameEl.textContent = rootPath.split(/[\\/]/).pop();
    await loadFileTree();
    initRecentProjects();
    if (switchingProject && !options.preserveConversation && typeof newConversation === 'function') {
        newConversation(typeof activeKind === 'function' ? activeKind() : 'chat');
    }
    return true;
}

// Drop the open project and return to a clean "no project" state — used by the
// classic "Aucun projet" chat group so the AI answers with no project context.
function clearProject(options = {}) {
    if (!state.projectRoot) return;
    window.dispatchEvent(new Event('zaalis-conversation-change'));
    const lang = state.language || 'fr';
    state.projectRoot = null;
    state.openFiles = {};
    state.activeFile = null;
    state.lastContextRoot = null;
    if (typeof textarea !== 'undefined' && textarea) textarea.value = '';
    if (typeof renderTabs === 'function') renderTabs();
    const nameEl = $('#project-name');
    if (nameEl) {
        nameEl.setAttribute('data-i18n', 'no-project');
        nameEl.textContent = TRANSLATIONS[lang]['no-project'] || uiText('Aucun projet');
    }
    saveState();
    loadFileTree();        // empties the explorer (handles null root)
    initRecentProjects();
    if (!options.preserveConversation && typeof newConversation === 'function') {
        newConversation(typeof activeKind === 'function' ? activeKind() : 'chat');
    }
}

