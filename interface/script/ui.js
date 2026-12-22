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
    const text = option ? String(option.textContent || '') : '';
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
function updateSubmodelDropdown() {
    const model = modelSelect.value;
    const subs = submodelsFor(model);
    const previous = submodelSelect.value || state.config.aiSubmodel;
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
        if (!subs.length) {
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

modelSelect.addEventListener('change', () => {
    state.config.aiModel = modelSelect.value;
    updateSubmodelDropdown();
    
    // Auto-select the newest submodel for the newly chosen provider
    const model = modelSelect.value;
    const subs = submodelsFor(model);
    if (subs.length) {
        submodelSelect.value = subs[0]; // Newest model is first in the list
    }
    
    state.config.aiSubmodel = submodelSelect.value;
    saveState();
    
    createCustomSelect('ai-submodel');
    
    checkReasoningCompatibility();
    updateAttachAvailability();
    applyModelColor();
    updateTokenMeter();
    maybeWarnSmallLocalModel();
});
submodelSelect.addEventListener('change', () => {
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
    } catch {}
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
    if (title) title.textContent = lang === 'en' ? 'Project path changed' : 'Chemin du projet modifie';
    if (message) message.textContent = lang === 'en'
        ? `The folder "${path}" can no longer be found. Update the saved path or remove this project from the recent list.`
        : `Le dossier "${path}" est introuvable. Mettez a jour son chemin en choisissant le nouvel emplacement, ou retirez ce projet de la liste recente.`;
    if (update) update.textContent = lang === 'en' ? 'Update path' : 'Mettre a jour le chemin';
    if (remove) remove.textContent = lang === 'en' ? 'Remove project' : 'Supprimer le projet';
    $('#project-path-moved-modal').classList.add('active');
}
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
        const status = await projectPathStatus(rootPath);
        if (status === 'missing') {
            showMovedProjectPathModal(rootPath);
            return false;
        }
        if (status === 'unavailable') {
            const lang = state.language || 'fr';
            showToast(lang === 'en' ? 'Project unavailable' : 'Projet indisponible',
                lang === 'en' ? 'The folder could not be checked. Please try again.' : 'Le dossier n a pas pu etre verifie. Reessayez.',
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

// ==========================================================
//  FILE TREE
// ==========================================================
const ICON_FILE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#6d8086" stroke-width="1.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 16h5" stroke-linecap="round"/></svg>';
// Centered confirmation bubble (replaces the ugly browser window.confirm).
function customConfirm(message, opts) {
    opts = { viewport: true, ...opts };
    return new Promise(resolve => {
        const modal = $('#confirm-modal');
        const lang = state.language || 'fr';
        $('#confirm-title').textContent = opts.title || (lang === 'en' ? 'Confirm' : 'Confirmation');
        $('#confirm-msg').textContent = message;
        const yes = $('#confirm-yes'), no = $('#confirm-no');
        yes.textContent = opts.okText || (lang === 'en' ? 'Confirm' : 'Confirmer');
        no.textContent  = opts.cancelText || (lang === 'en' ? 'Cancel' : 'Annuler');
        yes.classList.toggle('btn-danger', !!opts.danger);
        const close = (ok) => {
            modal.classList.remove('active');
            yes.removeEventListener('click', onYes);
            no.removeEventListener('click', onNo);
            modal.removeEventListener('click', onBg);
            resolve(ok);
        };
        const onYes = () => close(true);
        const onNo  = () => close(false);
        const onBg  = (e) => { if (e.target.id === 'confirm-modal') close(false); };
        yes.addEventListener('click', onYes);
        no.addEventListener('click', onNo);
        modal.addEventListener('click', onBg);
        modal.classList.add('active');
    });
}

// Mapping filename -> known icon (extension or special-name). icon-fichier/<key>.svg
const FILE_ICON_MAP = {
    js:'js', mjs:'mjs', cjs:'cjs', ts:'ts', jsx:'jsx', tsx:'tsx',
    html:'html', htm:'htm', css:'css', scss:'scss', sass:'sass',
    json:'json', md:'md', markdown:'markdown',
    py:'py', pyc:'py', pyw:'py', java:'java', kt:'kt', c:'c', h:'h', cpp:'cpp', cc:'cc', hpp:'hpp',
    cs:'cs', go:'go', rs:'rs', rb:'rb', php:'php', swift:'swift', sql:'sql',
    sh:'sh', bat:'bat', ps1:'ps1', yml:'yml', yaml:'yaml', toml:'toml',
    xml:'xml', vue:'vue', svelte:'svelte', txt:'txt', log:'log', env:'env',
    svg:'svg', png:'png', jpg:'jpg', jpeg:'jpeg', gif:'gif', webp:'webp', ico:'ico', icns:'ico',
    pdf:'pdf', zip:'zip', lock:'lock', rar:'zip', '7z':'zip', tar:'zip', gz:'zip'
};
// Special full-name matching for dotfiles and config files
const FILE_NAME_MAP = {
    '.gitignore':'default', '.gitattributes':'default',
    'dockerfile':'bat', 'makefile':'bat', 'cmakelists.txt':'toml',
    'readme.md':'md', 'license':'txt', 'changelog.md':'md'
};
function fileIconHtml(name) {
    const lower = (name || '').toLowerCase();
    let key = 'default';
    // Check full filename first
    if (FILE_NAME_MAP[lower]) key = FILE_NAME_MAP[lower];
    else if (lower === '.env' || lower.endsWith('.env')) key = 'env';
    else if (lower.endsWith('.lock') || lower === 'package-lock.json') key = 'lock';
    else {
        const m = lower.match(/\.([a-z0-9]+)$/);
        if (m && FILE_ICON_MAP[m[1]]) key = FILE_ICON_MAP[m[1]];
    }
    return `<img class="file-icon" src="icon-fichier/${key}.svg" alt="" width="16" height="16">`;
}
const ICON_FOLDER = '<svg width="16" height="16" viewBox="0 0 24 24" fill="#1a1a1e" stroke="#888" stroke-width="2.5" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
const ICON_FOLDER_OPEN = '<svg width="16" height="16" viewBox="0 0 24 24" fill="#252528" stroke="#aaa" stroke-width="2.5" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
const ICON_CHEVRON_R = '<svg width="10" height="10" viewBox="0 0 24 24"><polygon points="8 4 20 12 8 20" fill="#888"/></svg>';
const ICON_CHEVRON_D = '<svg width="10" height="10" viewBox="0 0 24 24"><polygon points="4 8 20 8 12 20" fill="#aaa"/></svg>';

async function loadFileTree() {
    const fileTree = $('#file-tree');
    if (!fileTree) return;
    const titleEl = document.querySelector('.sidebar-title span');
    const stack = $('#sidebar-stack');
    const lang = state.language || 'fr';

    if (!state.projectRoot) {
        document.body.classList.remove('project-open');
        if (stack) {
            stack.classList.add('no-project');
            stack.classList.remove('project-open');
        }
        if (titleEl) {
            titleEl.textContent = TRANSLATIONS[lang]['conversations-header'] || uiText('CONVERSATIONS');
            titleEl.removeAttribute('data-i18n');
        }
        fileTree.innerHTML = '';
        renderNoProjectConversations($('#sidebar-conversations-list'));
        return;
    }

    document.body.classList.add('project-open');
    if (stack) {
        stack.classList.remove('no-project');
        stack.classList.add('project-open');
    }
    if (titleEl) {
        titleEl.textContent = TRANSLATIONS[lang]['files-header'] || uiText('FICHIERS');
        titleEl.setAttribute('data-i18n', 'files-header');
    }
    fileTree.innerHTML = '';
    const files = await fetchFiles('');
    renderTree(files, fileTree, 0);
    renderSidebarConversations();
}

function renderNoProjectConversations(container) {
    if (!container) return;
    const lang = state.language || 'fr';
    const kind = (typeof activeKind === 'function') ? activeKind() : 'chat';
    const storeKey = kind === 'agents' ? 'agentConversations' : 'conversations';
    const curIdKey = kind === 'agents' ? 'currentAgentConvId' : 'currentConvId';
    const curId = state[curIdKey];
    
    const convs = (state[storeKey] || [])
        .filter(c => !c.project && !c.archived)
        .sort((a, b) => (parseInt(b.id, 10) || 0) - (parseInt(a.id, 10) || 0));

    container.innerHTML = '';

    // "+ Nouveau chat" button at the top of the conversations list
    const newChatBtn = document.createElement('button');
    newChatBtn.className = 'sidebar-no-project-new-chat-btn';
    newChatBtn.type = 'button';
    newChatBtn.innerHTML = `
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
        <span>${lang === 'fr' ? 'Nouveau chat' : 'New chat'}</span>
    `;
    newChatBtn.addEventListener('click', () => {
        if (typeof newConversation === 'function') {
            newConversation(kind);
        }
    });
    container.appendChild(newChatBtn);

    if (convs.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'convo-empty';
        empty.textContent = TRANSLATIONS[lang]['history-empty'] || uiText('Aucune conversation');
        container.appendChild(empty);
        return;
    }

    convs.forEach(conv => {
        const row = document.createElement('div');
        row.className = 'convo-item' + (conv.id === curId ? ' active' : '');
        row.title = conv.date || '';
        
        const titleEl = document.createElement('span');
        titleEl.className = 'convo-title';
        titleEl.textContent = conv.title;
        row.addEventListener('click', () => {
            if (typeof loadConversation === 'function') loadConversation(kind, conv.id);
        });
        row.appendChild(titleEl);
        container.appendChild(row);
    });
}

function renderSidebarConversations() {
    const container = $('#sidebar-conversations-list');
    if (!container) return;

    const lang = state.language || 'fr';
    const kind = (typeof activeKind === 'function') ? activeKind() : 'chat';
    const curIdKey = kind === 'agents' ? 'currentAgentConvId' : 'currentConvId';
    const curId = state[curIdKey];
    const projectPath = state.projectRoot;
    const folderName = projectPath ? projectPath.split(/[\\/]/).filter(Boolean).pop() : '';
    if (!projectPath) {
        renderNoProjectConversations(container);
        return;
    }
    const convs = projectPath ? conversationsForProject(projectPath, folderName, kind).filter(c => !c.archived) : [];

    container.innerHTML = '';

    const newChatBtn = document.createElement('button');
    newChatBtn.className = 'sidebar-no-project-new-chat-btn';
    newChatBtn.type = 'button';
    newChatBtn.innerHTML = `
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
        <span>${lang === 'fr' ? 'Nouveau chat' : 'New chat'}</span>
    `;
    newChatBtn.addEventListener('click', () => {
        if (typeof newConversation === 'function') newConversation(kind);
    });
    container.appendChild(newChatBtn);

    if (!projectPath || convs.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'convo-empty';
        empty.textContent = TRANSLATIONS[lang]['history-empty'] || uiText('Aucune conversation');
        container.appendChild(empty);
        return;
    }

    convs.forEach(conv => {
        const row = document.createElement('div');
        row.className = 'convo-item' + (conv.id === curId ? ' active' : '');
        row.title = conv.date || '';

        const titleEl = document.createElement('span');
        titleEl.className = 'convo-title';
        titleEl.textContent = conv.title;
        row.addEventListener('click', () => {
            if (typeof loadConversation === 'function') loadConversation(kind, conv.id);
        });
        row.appendChild(titleEl);
        container.appendChild(row);
    });
}

async function fetchFiles(subPath) {
    try {
        let url = `/api/files?root=${encodeURIComponent(state.projectRoot)}`;
        if (subPath) url += `&path=${encodeURIComponent(subPath)}`;
        const res = await fetch(url);
        if (!res.ok) return [];
        const data = await res.json();
        return Array.isArray(data) ? data : [];
    } catch { return []; }
}

function renderTree(files, container, depth) {
    files.forEach(f => {
        const item = document.createElement('div');
        item.className = 'tree-item';
        item.style.paddingLeft = (12 + depth * 16) + 'px';
        item.draggable = true;
        item.addEventListener('dragstart', e => {
            e.dataTransfer.setData('application/x-zaalis-path', JSON.stringify({ path: f.path, name: f.name, isDirectory: f.isDirectory }));
            e.dataTransfer.effectAllowed = 'copy';
        });

        if (f.isDirectory) {
            item.innerHTML = `${ICON_CHEVRON_R} ${ICON_FOLDER} <span class="tree-label">${f.name}</span>`;
            let expanded = false;
            item.addEventListener('click', async e => {
                e.stopPropagation();
                const childContainer = item.nextElementSibling;
                if (expanded && childContainer && childContainer.classList.contains('tree-children')) {
                    childContainer.remove();
                    expanded = false;
                    item.innerHTML = `${ICON_CHEVRON_R} ${ICON_FOLDER} <span class="tree-label">${f.name}</span>`;
                    return;
                }
                const sub = await fetchFiles(f.path);
                const wrap = document.createElement('div');
                wrap.className = 'tree-children';
                renderTree(sub, wrap, depth + 1);
                item.after(wrap);
                expanded = true;
                item.innerHTML = `${ICON_CHEVRON_D} ${ICON_FOLDER_OPEN} <span class="tree-label">${f.name}</span>`;
            });
        } else {
            item.innerHTML = `${fileIconHtml(f.name)} <span class="tree-label">${f.name}</span>`;
            item.addEventListener('click', e => {
                e.stopPropagation();
                $$('.tree-item').forEach(el => el.classList.remove('active'));
                item.classList.add('active');
                openFile(f.path, f.name);
            });
        }
        container.appendChild(item);
    });
}

// ==========================================================
//  FILE EDITOR
// ==========================================================
// ==========================================================
//  FILE TABS & EDITOR
// ==========================================================
function updateGutter(content) {
    const g = $('#line-gutter');
    if (!g) return;
    const n = (content || '').split('\n').length;
    const cur = g.childElementCount;
    if (cur === n) return;
    // Diff instead of rebuild: append/remove only the trailing line numbers, so
    // typing in a large file no longer recreates thousands of DOM nodes.
    if (n > cur) {
        let html = '';
        for (let i = cur; i < n; i++) html += `<div>${i + 1}</div>`;
        g.insertAdjacentHTML('beforeend', html);
    } else {
        while (g.childElementCount > n) g.removeChild(g.lastElementChild);
    }
}

const textarea = $('#code-textarea');

// ==========================================================
//  SYNTAX HIGHLIGHTING (lightweight, local, VS Code-like colors)
// ==========================================================
const escHL = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const HL_KEYWORDS = '(?:const|let|var|function|return|if|else|elif|for|while|do|switch|case|break|continue|new|class|extends|super|this|self|import|from|export|default|async|await|try|catch|finally|throw|typeof|instanceof|in|of|void|delete|yield|static|get|set|public|private|protected|def|lambda|pass|with|as|global|nonlocal|raise|except|and|or|not|is|None|True|False|print|fn|pub|use|mut|struct|enum|impl|trait|match|where|package|func|type|interface|map|range|defer|go|select|chan|namespace|using|include|sizeof|template|virtual|override|final|abstract|implements|module|require|then|begin|echo|local|nil|undefined|true|false|null)';
const HL_MASTER = new RegExp(
    '(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/|#[^\\n]*|<!--[\\s\\S]*?-->)' +        // 1 comment
    '|("(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|`(?:\\\\.|[^`\\\\])*`)' +   // 2 string
    '|(\\b0x[\\da-fA-F]+\\b|\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b)' +          // 3 number
    '|(\\b' + HL_KEYWORDS + '\\b)' +                                             // 4 keyword
    '|([A-Za-z_$][\\w$]*)(?=\\s*\\()' +                                          // 5 function call
    '|(\\b[A-Z][A-Za-z0-9_]*\\b)',                                              // 6 Type / Class
    'g'
);
function highlightCode(code) {
    let out = '', last = 0, m;
    HL_MASTER.lastIndex = 0;
    while ((m = HL_MASTER.exec(code)) !== null) {
        if (m.index > last) out += escHL(code.slice(last, m.index));
        const t = m[0];
        const cls = m[1] ? 'tok-comment' : m[2] ? 'tok-string' : m[3] ? 'tok-number'
            : m[4] ? 'tok-keyword' : (m[5] !== undefined ? 'tok-func' : 'tok-type');
        out += '<span class="' + cls + '">' + escHL(t) + '</span>';
        last = m.index + t.length;
        if (t.length === 0) HL_MASTER.lastIndex++;
    }
    out += escHL(code.slice(last));
    return out;
}
function syncEditorScroll() {
    const pre = $('#code-highlight');
    if (pre) { pre.scrollTop = textarea.scrollTop; pre.scrollLeft = textarea.scrollLeft; }
    const g = $('#line-gutter');
    if (g) g.scrollTop = textarea.scrollTop;
}
let _hlRaf = 0;
function renderHighlight() {
    const pre = $('#code-highlight');
    const code = pre && pre.querySelector('code');
    if (!code) return;
    const val = textarea.value;
    // Skip highlighting very large files so typing never lags.
    code.innerHTML = val.length > 200000 ? escHL(val) + '\n' : highlightCode(val) + '\n';
    syncEditorScroll();
}
function scheduleHighlight() {
    if (_hlRaf) cancelAnimationFrame(_hlRaf);
    _hlRaf = requestAnimationFrame(renderHighlight);
}

function renderTabs() {
    const tabBar = $('#tab-bar');
    tabBar.innerHTML = '';

    const filePaths = Object.keys(state.openFiles);
    if (filePaths.length === 0) {
        const lang = state.language || 'fr';
        tabBar.innerHTML = `<div class="tab active" data-file="welcome"><span class="tab-name" data-i18n="welcome-tab">${TRANSLATIONS[lang]['welcome-tab']}</span></div>`;
        $('#welcome-screen').classList.remove('hidden');
        $('#code-editor').classList.add('hidden');
        $('#status-file').textContent = '--';
        $('#status-saved').textContent = '';
        state.activeFile = null;
        return;
    }

    filePaths.forEach(filePath => {
        const fileData = state.openFiles[filePath];
        const isActive = filePath === state.activeFile;

        const tab = document.createElement('div');
        tab.className = `tab ${isActive ? 'active' : ''}`;
        tab.dataset.file = filePath;

        // File-type icon (HTML, JS, CSS...) before the name.
        const ico = document.createElement('span');
        ico.className = 'tab-icon';
        ico.innerHTML = fileIconHtml(fileData.name);
        tab.appendChild(ico);

        const nameSpan = document.createElement('span');
        nameSpan.className = 'tab-name';
        nameSpan.textContent = fileData.name;
        tab.appendChild(nameSpan);

        if (fileData.unsaved) {
            const dot = document.createElement('span');
            dot.className = 'tab-unsaved-dot';
            tab.appendChild(dot);
        }

        const closeBtn = document.createElement('button');
        closeBtn.className = 'tab-close';
        closeBtn.innerHTML = '&times;';
        closeBtn.addEventListener('click', e => {
            e.stopPropagation();
            closeFile(filePath);
        });
        tab.appendChild(closeBtn);

        tab.addEventListener('click', () => {
            switchToFile(filePath);
        });

        tabBar.appendChild(tab);
    });

    if (state.activeFile && state.openFiles[state.activeFile]) {
        $('#welcome-screen').classList.add('hidden');
        $('#code-editor').classList.remove('hidden');
        const fileData = state.openFiles[state.activeFile];
        const lang = state.language || 'fr';
        $('#status-file').textContent = state.activeFile;
        $('#status-saved').textContent = fileData.unsaved ? (TRANSLATIONS[lang]['unsaved-indicator'] || uiText('(non enregistre)')) : '';
        $('#status-saved').style.color = fileData.unsaved ? 'var(--yellow)' : 'var(--green)';
    } else {
        switchToFile(filePaths[0]);
    }
}

function switchToFile(filePath) {
    if (!state.openFiles[filePath]) return;
    state.activeFile = filePath;
    
    const fileData = state.openFiles[filePath];
    if (textarea.value !== fileData.content) {
        textarea.value = fileData.content;
        updateGutter(fileData.content);
    }
    renderHighlight();
    renderTabs();
}

function closeFile(filePath) {
    if (!state.openFiles[filePath]) return;
    
    if (state.openFiles[filePath].unsaved) {
        const lang = state.language || 'fr';
        const msgConfirm = lang === 'en'
            ? `The file ${state.openFiles[filePath].name} has unsaved changes. Do you really want to close it?`
            : `Le fichier ${state.openFiles[filePath].name} a des modifications non enregistrees. Voulez-vous vraiment le fermer ?`;
        if (!confirm(msgConfirm)) {
            return;
        }
    }

    delete state.openFiles[filePath];

    if (state.activeFile === filePath) {
        const keys = Object.keys(state.openFiles);
        if (keys.length > 0) {
            state.activeFile = keys[keys.length - 1];
        } else {
            state.activeFile = null;
        }
    }

    renderTabs();
}

async function openFile(filePath, fileName) {
    try {
        if (state.openFiles[filePath]) {
            switchToFile(filePath);
            return;
        }

        const res = await fetch(`/api/file?root=${encodeURIComponent(state.projectRoot)}&path=${encodeURIComponent(filePath)}`);
        const data = await res.json();
        if (data.error) throw new Error(data.error);

        state.openFiles[filePath] = {
            name: fileName,
            content: data.content,
            unsaved: false
        };
        state.activeFile = filePath;

        $('#welcome-screen').classList.add('hidden');
        $('#code-editor').classList.remove('hidden');
        textarea.value = data.content;
        updateGutter(data.content);
        renderHighlight();

        renderTabs();
    } catch (err) {
        const lang = state.language || 'fr';
        const prefix = lang === 'en' ? 'Error: ' : 'Erreur: ';
        addMsg($('#chat-messages'), 'system', null, prefix + err.message);
    }
}

textarea.addEventListener('input', () => {
    if (!state.activeFile || !state.openFiles[state.activeFile]) return;
    const fileData = state.openFiles[state.activeFile];
    fileData.content = textarea.value;
    updateGutter(textarea.value);
    scheduleHighlight();
    if (!fileData.unsaved) {
        fileData.unsaved = true;
        renderTabs();
    }
});

textarea.addEventListener('scroll', syncEditorScroll);

textarea.addEventListener('keydown', e => {
    if (e.key === 'Tab') {
        e.preventDefault();
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        textarea.value = textarea.value.substring(0, start) + '    ' + textarea.value.substring(end);
        textarea.selectionStart = textarea.selectionEnd = start + 4;
        textarea.dispatchEvent(new Event('input'));
    }
});

document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        saveCurrentFile();
    }
});

async function saveCurrentFile() {
    if (!state.activeFile || !state.openFiles[state.activeFile] || !state.projectRoot) return;
    const filePath = state.activeFile;
    const fileData = state.openFiles[filePath];
    try {
        const res = await fetch('/api/file', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                root: state.projectRoot,
                path: filePath,
                content: fileData.content
            })
        });
        const data = await res.json();
        if (data.error) throw new Error(data.error);
        
        const lang = state.language || 'fr';
        fileData.unsaved = false;
        $('#status-saved').textContent = TRANSLATIONS[lang]['saved-indicator'] || uiText('Enregistre');
        $('#status-saved').style.color = 'var(--green)';
        renderTabs();
        setTimeout(() => { 
            if (state.activeFile === filePath && !fileData.unsaved) {
                $('#status-saved').textContent = ''; 
            }
        }, 2000);
    } catch (err) {
        const lang = state.language || 'fr';
        $('#status-saved').textContent = TRANSLATIONS[lang]['error-indicator'] || uiText('Erreur');
        $('#status-saved').style.color = 'var(--red)';
    }
}

// ==========================================================
//  EDITOR RIGHT-CLICK MENU — ask the selected AI about the code
// ==========================================================
const editorCtxMenu = document.createElement('div');
editorCtxMenu.className = 'ctx-menu';
editorCtxMenu.id = 'editor-ctx-menu';
document.body.appendChild(editorCtxMenu);

function closeEditorCtx() { editorCtxMenu.classList.remove('open'); }

function editorCurrentLine() {
    const v = textarea.value, pos = textarea.selectionStart;
    const start = v.lastIndexOf('\n', pos - 1) + 1;
    let end = v.indexOf('\n', pos);
    if (end === -1) end = v.length;
    return { text: v.slice(start, end), lineNo: v.slice(0, start).split('\n').length };
}
const editorHasSelection = () => textarea.selectionStart !== textarea.selectionEnd;

function switchToChatView() {
    $$('.ai-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === 'chat'));
    $$('.ai-view').forEach(v => v.classList.toggle('active', v.id === 'view-chat'));
}

function editorCtxAction(scope) {
    const lang = state.language || 'fr';
    const file = state.activeFile || '';
    const ext = (file.split('.').pop() || '').toLowerCase();
    const v = textarea.value;
    let snippet, label;
    if (scope === 'selection') {
        snippet = v.slice(textarea.selectionStart, textarea.selectionEnd);
        label = `${file} (${lang === 'en' ? 'selection' : 'sélection'})`;
    } else if (scope === 'line') {
        const li = editorCurrentLine();
        snippet = li.text;
        label = `${file} (${lang === 'en' ? 'line' : 'ligne'} ${li.lineNo})`;
    } else {
        snippet = v;
        label = file;
    }
    switchToChatView();

    if (scope === 'add') {
        const input = $('#chat-input');
        input.value = (lang === 'en'
            ? `Here is \`${file}\` for context:\n\`\`\`${ext}\n${v}\n\`\`\`\n`
            : `Voici \`${file}\` pour le contexte :\n\`\`\`${ext}\n${v}\n\`\`\`\n`);
        input.dispatchEvent(new Event('input'));
        input.focus();
        return;
    }

    if (scope === 'explain') {
        // Explain the selection if there is one, otherwise the current line.
        let snip, lbl;
        if (editorHasSelection()) {
            snip = v.slice(textarea.selectionStart, textarea.selectionEnd);
            lbl = `${file} (${lang === 'en' ? 'selection' : 'sélection'})`;
        } else {
            const li = editorCurrentLine();
            snip = li.text;
            lbl = `${file} (${lang === 'en' ? 'line' : 'ligne'} ${li.lineNo})`;
        }
        sendChat(lang === 'en'
            ? `Explain clearly and simply what this code does and what it is for (from \`${lbl}\`). Do not modify anything, just explain.\n\n\`\`\`${ext}\n${snip}\n\`\`\``
            : `Explique clairement et simplement à quoi sert ce code et ce qu'il fait (extrait de \`${lbl}\`). Ne modifie rien, explique seulement.\n\n\`\`\`${ext}\n${snip}\n\`\`\``);
        return;
    }

    const prompt = lang === 'en'
        ? `Review the following code from \`${label}\`. Find errors, bugs and possible improvements. For now DO NOT modify anything: list the issues you find, then ask me whether you should fix them. After I confirm and you apply a fix, give me a short report of what you changed.\n\n\`\`\`${ext}\n${snippet}\n\`\`\``
        : `Analyse le code suivant de \`${label}\`. Repère les erreurs, bugs et améliorations possibles. Pour l'instant NE modifie rien : liste les problèmes trouvés, puis demande-moi si tu dois les corriger. Une fois que je confirme et que tu appliques une correction, fais-moi un court rapport de ce que tu as changé.\n\n\`\`\`${ext}\n${snippet}\n\`\`\``;
    sendChat(prompt);
}

function openEditorCtx(x, y) {
    const lang = state.language || 'fr';
    const sel = editorHasSelection();
    const spark = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 3l1.9 4.8L19 9.6l-4.8 1.9L12 16l-1.9-4.5L5 9.6l5.1-1.8z"/></svg>';
    let html = `<div class="ctx-label">${lang === 'en' ? 'Ask the AI' : 'Demander à l’IA'}</div>`;
    html += `<div class="ctx-item" data-scope="file">${spark}<span>${lang === 'en' ? 'Review the whole file' : 'Analyser le fichier'}</span></div>`;
    if (sel) html += `<div class="ctx-item" data-scope="selection">${spark}<span>${lang === 'en' ? 'Review the selection' : 'Analyser la sélection'}</span></div>`;
    else html += `<div class="ctx-item" data-scope="line">${spark}<span>${lang === 'en' ? 'Review this line' : 'Analyser la ligne'}</span></div>`;
    html += `<div class="ctx-sep"></div>`;
    html += `<div class="ctx-item" data-scope="add">${spark}<span>${lang === 'en' ? 'Add file to chat' : 'Ajouter le fichier au chat'}</span></div>`;
    html += `<div class="ctx-item" data-scope="explain">${spark}<span>${lang === 'en' ? 'Explain' : 'Explication'}</span></div>`;
    editorCtxMenu.innerHTML = html;
    editorCtxMenu.querySelectorAll('.ctx-item').forEach(it => {
        it.addEventListener('click', () => { const s = it.dataset.scope; closeEditorCtx(); editorCtxAction(s); });
    });
    editorCtxMenu.style.left = Math.min(x, window.innerWidth - 230) + 'px';
    editorCtxMenu.style.top = Math.min(y, window.innerHeight - 220) + 'px';
    editorCtxMenu.classList.add('open');
}

textarea.addEventListener('contextmenu', e => {
    if (!state.activeFile) return;
    e.preventDefault();
    openEditorCtx(e.clientX, e.clientY);
});
document.addEventListener('click', e => { if (!editorCtxMenu.contains(e.target)) closeEditorCtx(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeEditorCtx(); });
window.addEventListener('blur', closeEditorCtx);

// ==========================================================
//  PROFILE
// ==========================================================
function initProfile() {
    $('#profile-pseudo').value = state.profile.pseudo;
    updateProfileUI();
}

// Persist the profile on the user's ACCOUNT (server-side), so the pseudo and
// photo are tied to the email and survive restarts / other machines.
function saveProfileToServer() {
    fetch('/api/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pseudo: state.profile.pseudo, photo: state.profile.photo || '' })
    }).catch(() => {});
}

// Apply the profile returned by the server (login / register / session check).
function applyServerProfile(profile) {
    if (profile && typeof profile === 'object') {
        if (profile.pseudo) state.profile.pseudo = profile.pseudo;
        state.profile.photo = profile.photo || '';
        saveState();
    }
    const pseudoInput = $('#profile-pseudo');
    if (pseudoInput) pseudoInput.value = state.profile.pseudo || '';
    updateProfileUI();
}

function updateProfileUI() {
    const lang = state.language || 'fr';
    const name = state.profile.pseudo || TRANSLATIONS[lang]['default-username'];
    const letter = name ? name.charAt(0).toUpperCase() : 'U';
    $('#profile-name').textContent = name;
    window.ZaalisWelcome?.render();
    const removePhoto = $('#remove-profile-photo');

    if (state.profile.photo) {
        $('#profile-avatar').innerHTML = `<img src="${state.profile.photo}" alt="">`;
        $('#profile-avatar-large').innerHTML = `<img src="${state.profile.photo}" alt="">`;
    } else {
        $('#profile-avatar').textContent = letter;
        $('#profile-avatar-large').textContent = letter;
    }
    if (removePhoto) removePhoto.classList.toggle('hidden', !state.profile.photo);
}

const sidebarProfileBtn = $('#sidebar-profile');
function toggleProfilePopup() {
    const open = $('#profile-popup').classList.toggle('open');
    sidebarProfileBtn.setAttribute('aria-expanded', String(open));
}
sidebarProfileBtn.addEventListener('click', e => {
    e.stopPropagation();
    toggleProfilePopup();
});
sidebarProfileBtn.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        toggleProfilePopup();
    }
});

// Clicks inside the popup must not bubble to the document handler (which closes it).
$('#profile-popup').addEventListener('click', e => e.stopPropagation());

// Click the avatar circle -> open the file explorer to pick a photo.
$('#profile-avatar-large').addEventListener('click', () => $('#profile-photo-input').click());
$('#profile-photo-input').addEventListener('change', e => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
        state.profile.photo = String(reader.result || '');
        saveState();
        updateProfileUI();
        saveProfileToServer();
    };
    reader.readAsDataURL(file);
    e.target.value = '';
});

const removeProfilePhoto = $('#remove-profile-photo');
if (removeProfilePhoto) removeProfilePhoto.addEventListener('click', () => {
    state.profile.photo = '';
    const photoInput = $('#profile-photo-input');
    if (photoInput) photoInput.value = '';
    saveState();
    updateProfileUI();
    saveProfileToServer();
});

$('#save-profile').addEventListener('click', () => {
    state.profile.pseudo = $('#profile-pseudo').value.trim() || uiText('Utilisateur');
    saveState();
    updateProfileUI();
    $('#profile-popup').classList.remove('open');
    $('#sidebar-profile')?.setAttribute('aria-expanded', 'false');
    saveProfileToServer();
});

// MODEL SUB-SELECTOR — moved to top (before INIT)

// ==========================================================
//  AUTHENTICATION (mandatory login at startup)
// ==========================================================
function showAuthError(msg) {
    $('#auth-notice')?.classList.remove('show');
    const el = $('#auth-error');
    el.textContent = msg;
    el.classList.add('show');
}
function showAuthNotice(msg) {
    $('#auth-error').classList.remove('show');
    const el = $('#auth-notice');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
}
function hideAuthError() {
    $('#auth-error').classList.remove('show');
    $('#auth-notice')?.classList.remove('show');
    $$('#auth-overlay [aria-invalid="true"]').forEach(input => input.removeAttribute('aria-invalid'));
}
// Same rule as the server: 8 characters, a letter and a digit.
function authPasswordProblem(password) {
    if (password.length < 8) return uiText('Le mot de passe doit contenir au moins 8 caractères.');
    if (!/[A-Za-zÀ-ÿ]/.test(password) || !/\d/.test(password)) return uiText('Le mot de passe doit contenir au moins une lettre et un chiffre.');
    return '';
}
function authInvalid(input, message) {
    input.setAttribute('aria-invalid', 'true');
    input.focus();
    showAuthError(message);
}
function showAuthForm(id) {
    hideAuthError();
    ['login-form', 'register-form', 'forgot-form'].forEach(form => $('#' + form)?.classList.toggle('hidden', form !== id));
    $(`#${id} input`)?.focus();
}
async function withBusyButton(form, task) {
    const button = form.querySelector('.auth-submit');
    button.disabled = true;
    try { await task(); } finally { button.disabled = false; }
}

function showApp(email) {
    $('#auth-overlay').classList.add('hidden');
    $('#app').style.display = '';
    if (email) {
        const emailEl = $('#profile-email');
        if (emailEl) emailEl.textContent = email;
    }
    // Opale is linked by default: let it know the IDE is there.
    if (typeof loadOpaleStatus === 'function') loadOpaleStatus();
}
function showAuthOverlay() {
    $('#auth-overlay').classList.remove('hidden');
    $('#app').style.display = 'none';
    // Wipe any in-memory chats so they can't be seen before re-login.
    state.conversations = [];
    state.currentConvId = null;
    state.chatHistory = [];
    resetContextMeasure();
    state.agentConversations = [];
    state.currentAgentConvId = null;
    $('#chat-messages').innerHTML = '';
    renderHistory();
    updateTokenMeter();
}

// Reopen the last project once the user is authenticated.
function openSavedProject() {
    const query = new URLSearchParams(location.search);
    if (query.get('surface') === 'editor' && query.has('root')) {
        history.replaceState(null, '', '/?surface=editor');
        return applyEditorRequest(query);
    }
    if (state.projectRoot) return openProject(state.projectRoot, false, { preserveConversation: true });
}

async function applyEditorRequest(query) {
    const root = query.get('root');
    if (normalizeProjectPath(root) !== normalizeProjectPath(state.projectRoot) &&
        Object.values(state.openFiles).some(file => file.unsaved) &&
        !confirm(uiText('Changer de projet et abandonner les modifications non enregistrées ?'))) return;
    if (!root) { if (state.projectRoot) clearProject(); return; }
    const file = query.get('file');
    if (await openProject(root, false) && file) {
        await window.openFile(file, file.split(/[\\/]/).pop());
    }
}

if (new URLSearchParams(location.search).get('surface') === 'editor') {
    window.chrome?.webview?.addEventListener('message', event => {
        if (typeof event.data !== 'string') return;
        window.ZaalisWorkspace?.safelyNavigate(() => applyEditorRequest(new URLSearchParams(event.data)));
    });
}

// All authenticated entry points use the same initialization. A guest load
// cannot cache a failed provider list and leave it missing after signing in.
let authenticatedInit = null;
function initializeAuthenticatedApp(data) {
    if (authenticatedInit) return authenticatedInit;
    authenticatedInit = (async () => {
        showApp(data.email);
        applyServerProfile(data.profile);
        await Promise.allSettled([
            loadPermissionPreference(), loadSharedHardwareConfig(),
            loadUserChats(), loadCompatProviders()
        ]);
        migrateRetiredModelState();
        restoreConfiguredModelSelection();
        window.ZaalisWorkspace?.refreshCapabilities(true);
        // Session resume: the last project, then (once it is open) conversations, files and tab.
        window.ZaalisSession?.prepare();
        const opening = openSavedProject();
        window.ZaalisSession?.resume(opening);
        syncOllamaModels(); setTimeout(syncOllamaModels, 3000);
        if (typeof loadGgufModels === 'function') loadGgufModels();
    })().finally(() => { authenticatedInit = null; });
    return authenticatedInit;
}

function setupAuth() {
    // Switch between the login, register and forgotten-password forms.
    $('#show-register').addEventListener('click', e => { e.preventDefault(); showAuthForm('register-form'); });
    $('#show-login').addEventListener('click', e => { e.preventDefault(); showAuthForm('login-form'); });
    $('#show-forgot')?.addEventListener('click', e => {
        e.preventDefault();
        const email = $('#login-email').value.trim();
        showAuthForm('forgot-form');
        if (email) $('#forgot-email').value = email;
    });
    $('#forgot-back')?.addEventListener('click', e => { e.preventDefault(); showAuthForm('login-form'); });

    // Forgotten password: the server opens a temporary page in this PC's
    // browser; if it cannot, the interface opens it itself.
    $('#forgot-form')?.addEventListener('submit', e => {
        e.preventDefault();
        hideAuthError();
        const input = $('#forgot-email'), email = input.value.trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return authInvalid(input, uiText('Adresse email invalide.'));
        withBusyButton($('#forgot-form'), async () => {
            try {
                const res = await fetch('/api/auth/password-reset/request', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, language: state.language })
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) return showAuthError(data.error || uiText('Ouverture impossible pour le moment.'));
                showAuthNotice(data.message);
                if (!data.opened && data.url) {
                    // Same origin page: no noopener, so a blocked pop-up can be detected.
                    const win = window.open(data.url, '_blank');
                    if (!win) {
                        const link = Object.assign(document.createElement('a'), { href: data.url, target: '_blank', textContent: uiText('Ouvrir la fenêtre de réinitialisation') });
                        link.className = 'auth-notice-link';
                        $('#auth-notice').append(document.createElement('br'), link);
                    }
                }
            } catch { showAuthError(uiText('Erreur de connexion au serveur.')); }
        });
    });

    // Login
    $('#login-form').addEventListener('submit', async e => {
        e.preventDefault();
        hideAuthError();
        const email = $('#login-email').value.trim();
        const password = $('#login-password').value;
        $('#login-password').value = ''; // avoid Chrome's "save password?" prompt
        try {
            const res = await fetch('/api/auth/login', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password })
            });
            const data = await res.json();
            if (!res.ok) return showAuthError(data.error || uiText('Connexion impossible.'));
            await initializeAuthenticatedApp(data);
        } catch { showAuthError(uiText('Erreur de connexion au serveur.')); }
    });

    // Register (password must be confirmed twice)
    $('#register-form').addEventListener('submit', async e => {
        e.preventDefault();
        hideAuthError();
        const firstName = $('#reg-firstname').value.trim();
        const lastName = $('#reg-lastname').value.trim();
        const email = $('#reg-email').value.trim();
        const password = $('#reg-password').value;
        const password2 = $('#reg-password2').value;
        const nameRule = /^\p{L}[\p{L}\p{M}' .-]{0,59}$/u;
        if (!nameRule.test(firstName)) return authInvalid($('#reg-firstname'), uiText('Indiquez votre prénom.'));
        if (!nameRule.test(lastName)) return authInvalid($('#reg-lastname'), uiText('Indiquez votre nom.'));
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return authInvalid($('#reg-email'), uiText('Adresse email invalide.'));
        const weak = authPasswordProblem(password);
        if (weak) return authInvalid($('#reg-password'), weak);
        if (password !== password2) return authInvalid($('#reg-password2'), uiText('Les deux mots de passe ne correspondent pas.'));
        // Clear the password fields so Chrome doesn't offer to save them.
        $('#reg-password').value = '';
        $('#reg-password2').value = '';
        try {
            const res = await fetch('/api/auth/register', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ firstName, lastName, email, password })
            });
            const data = await res.json();
            if (!res.ok) return showAuthError(data.error || uiText('Création de compte impossible.'));
            await initializeAuthenticatedApp(data);
        } catch { showAuthError(uiText('Erreur de connexion au serveur.')); }
    });

    // Logout
    const logoutBtn = $('#logout-btn');
    if (logoutBtn) logoutBtn.addEventListener('click', async () => {
        try { await fetch('/api/auth/logout', { method: 'POST' }); } catch {}
        showAuthOverlay();
    });
}

async function checkAuthAndInit() {
    try {
        const res = await fetch('/api/auth/me');
        const data = await res.json();
        if (data && data.authenticated) {
            await initializeAuthenticatedApp(data);
            return true;
        } else {
            showAuthOverlay();
        }
    } catch {
        showAuthOverlay();
    }
    return false;
}

// ==========================================================
//  UI: collapse sidebar / resize panels / collapse agent models / bounce
// ==========================================================
// One toggle (same icon, same place) collapses the sidebar to a thin rail.
// All the visual work (width, fades, the profile row staying anchored at the
// bottom) is driven by CSS classes in app.css; this only flips state, keeps
// the user's chosen expanded width, and manages ARIA.
const sbToggle = $('#sidebar-toggle');
if (sbToggle) {
    const sidebar = $('#sidebar');
    const app = $('#app');
    sbToggle.setAttribute('aria-expanded', String(!sidebar.classList.contains('collapsed')));
    sbToggle.addEventListener('click', () => {
        if (matchMedia('(max-width:900px)').matches) {
            const expanded = document.body.classList.toggle('ws-mobile-navigation');
            sbToggle.setAttribute('aria-expanded', String(expanded));
            window.dispatchEvent(new Event('resize'));
            return;
        }
        const collapsed = sidebar.classList.toggle('collapsed');
        app.classList.toggle('sidebar-collapsed', collapsed);
        sbToggle.setAttribute('aria-expanded', String(!collapsed));

        if (collapsed) {
            // Remember the width the user had set (manual resize or default)
            // so expanding restores it instead of snapping to a fixed value.
            const currentWidth = Math.round(sidebar.getBoundingClientRect().width);
            if (currentWidth > 80) sidebar.dataset.expandedWidth = currentWidth + 'px';
            sidebar.style.width = '';
            sidebar.style.minWidth = '';
        } else {
            sidebar.style.width = sidebar.dataset.expandedWidth || '';
            sidebar.style.minWidth = '';
        }
    });
}

// Drag the edges to resize the sidebar and the AI panel.
function makeResizer(id, target, side) {
    const handle = $('#' + id), el = $(target);
    if (!handle || !el) return;
    handle.addEventListener('mousedown', e => {
        e.preventDefault();
        handle.classList.add('dragging');
        el.classList.add('resizing-panel');
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        let raf = 0;
        let nextWidth = el.getBoundingClientRect().width;
        const applyWidth = () => {
            el.style.width = nextWidth + 'px';
            raf = 0;
        };
        const move = ev => {
            let w = side === 'left' ? ev.clientX : (window.innerWidth - ev.clientX);
            nextWidth = Math.max(180, Math.min(w, Math.round(window.innerWidth * 0.6)));
            if (!raf) raf = requestAnimationFrame(applyWidth);
        };
        const up = () => {
            if (raf) { cancelAnimationFrame(raf); applyWidth(); }
            handle.classList.remove('dragging');
            el.classList.remove('resizing-panel');
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            document.removeEventListener('mousemove', move);
            document.removeEventListener('mouseup', up);
        };
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', up);
    });
}
makeResizer('resizer-left', '#sidebar', 'left');
makeResizer('resizer-right', '#ai-panel', 'right');

const sidebarConvToggle = $('#sidebar-conversations-toggle');
if (sidebarConvToggle) sidebarConvToggle.addEventListener('click', () => {
    const section = $('#sidebar-conversations-section');
    if (!section) return;
    const collapsed = section.classList.toggle('collapsed');
    sidebarConvToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
});

const sidebarSplitter = $('#sidebar-splitter');
if (sidebarSplitter) sidebarSplitter.addEventListener('mousedown', e => {
    const stack = $('#sidebar-stack');
    const files = $('#sidebar-files-section');
    const conversations = $('#sidebar-conversations-section');
    if (!stack || !files || !conversations || conversations.classList.contains('collapsed')) return;
    e.preventDefault();
    sidebarSplitter.classList.add('dragging');
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';

    const move = ev => {
        const rect = stack.getBoundingClientRect();
        const splitterH = sidebarSplitter.getBoundingClientRect().height || 9;
        const total = rect.height - splitterH;
        const minConvs = 112;
        const minFiles = 118;
        const next = Math.max(minConvs, Math.min(ev.clientY - rect.top, total - minFiles));
        conversations.style.flex = `0 0 ${Math.round(next)}px`;
        files.style.flex = '1 1 auto';
    };
    const up = () => {
        sidebarSplitter.classList.remove('dragging');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
});

// Collapse / expand the agent model cards (chevron = house roof).
const agCollapse = $('#agents-collapse');
if (agCollapse) agCollapse.addEventListener('click', () => {
    const collapsed = $('#agents-list').classList.toggle('collapsed');
    agCollapse.classList.toggle('collapsed', collapsed);
});

// Discreet bounce on any button click. Capture phase so it still fires for
// buttons that call stopPropagation (e.g. the attach "+" button).
document.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    // The "jump to bottom" pill has its own translate-based bounce; the generic
    // scale bounce would override its translateY centering and make it jump.
    if (b.classList.contains('scroll-bottom-btn')) return;
    b.classList.remove('bounce');
    void b.offsetWidth; // restart the animation
    b.classList.add('bounce');
}, true);

// ==========================================================
//  SMART AUTO-SCROLL ("stick to bottom" + jump-to-bottom pill)
// ==========================================================
// While the AI streams, the message list should follow the text — but ONLY if
// the user is already at the bottom. The moment they scroll up to re-read, the
// view stops auto-following and a little down-arrow pill appears; clicking it
// gives a tiny bounce, smooth-scrolls to the bottom and re-engages following.
// Works identically for the Chat view and the Agents view.
const _scrollCtrls = new Map();
const PIN_THRESHOLD = 64; // px from the bottom that still counts as "at bottom"

function _pinCtrl(container) { return _scrollCtrls.get(container); }

function updatePinButton(container) {
    const c = _scrollCtrls.get(container);
    if (!c) return;
    const overflow = container.scrollHeight - container.clientHeight;
    // Show only when the user has scrolled up AND there is something to go down to.
    c.btn.classList.toggle('show', !c.pinned && overflow > 40);
}

function onContainerScroll(container) {
    const c = _scrollCtrls.get(container);
    if (!c || c.autoScrolling) return; // ignore our own programmatic scrolling
    const dist = container.scrollHeight - container.scrollTop - container.clientHeight;
    c.pinned = dist <= PIN_THRESHOLD;
    updatePinButton(container);
}

// Follow the bottom only if currently pinned (used by every streaming/append site).
function followScroll(container) {
    const c = _scrollCtrls.get(container);
    if (!c) { if (container) container.scrollTop = container.scrollHeight; return; }
    if (c.pinned) container.scrollTop = container.scrollHeight;
    updatePinButton(container);
}

// Force the view back to the bottom and re-pin (user sent a message / clicked the pill).
function forceScrollBottom(container, smooth) {
    const c = _scrollCtrls.get(container);
    if (!c) { if (container) container.scrollTop = container.scrollHeight; return; }
    c.pinned = true;
    c.autoScrolling = true;
    clearTimeout(c.autoTimer);
    const settle = () => {
        container.scrollTop = container.scrollHeight;
        updatePinButton(container);
    };
    if (smooth) {
        container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
        requestAnimationFrame(settle);
        setTimeout(settle, 80);
        setTimeout(settle, 220);
        // Guard against the smooth-scroll's intermediate scroll events un-pinning us.
        c.autoTimer = setTimeout(() => { settle(); c.autoScrolling = false; c.pinned = true; updatePinButton(container); }, 460);
    } else {
        settle();
        c.autoScrolling = false;
        updatePinButton(container);
    }
}

function initScrollPins() {
    ['#chat-messages', '#agents-log'].forEach(sel => {
        const container = document.querySelector(sel);
        if (!container || _scrollCtrls.has(container)) return;

        // Wrap the scroller so the pill can be absolutely positioned over its bottom.
        const wrap = document.createElement('div');
        wrap.className = 'scroll-pin-wrap';
        container.parentNode.insertBefore(wrap, container);
        wrap.appendChild(container);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'scroll-bottom-btn';
        btn.setAttribute('aria-label', 'Aller en bas');
        btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
        wrap.appendChild(btn);

        const c = { container, btn, pinned: true, autoScrolling: false, autoTimer: 0 };
        _scrollCtrls.set(container, c);

        container.addEventListener('scroll', () => onContainerScroll(container), { passive: true });
        // Scrolling up with the wheel un-pins immediately, even mid-stream.
        container.addEventListener('wheel', e => {
            if (e.deltaY < 0 && !c.autoScrolling) { c.pinned = false; updatePinButton(container); }
        }, { passive: true });

        btn.addEventListener('pointerdown', e => {
            e.preventDefault();
            e.stopPropagation();
            forceScrollBottom(container, false);
        });
        btn.addEventListener('click', e => {
            e.stopPropagation();
            btn.classList.remove('pin-bounce');
            void btn.offsetWidth; // restart the bounce animation
            btn.classList.add('pin-bounce');
            forceScrollBottom(container, true);
        });
    });
}

// Scripts are deferred, so the DOM is parsed by now.
initScrollPins();

// ==========================================================
//  CUSTOM SELECT DROPDOWNS
// ==========================================================
function createCustomSelect(selectId, opts) {
    opts = opts || {};
    const select = document.getElementById(selectId);
    if (!select) return;

    select.style.display = 'none';

    // Remove existing wrapper if present (to avoid duplicates on reload)
    const existing = document.getElementById(`custom-select-${selectId}`);
    if (existing) existing.remove();

    const wrapper = document.createElement('div');
    wrapper.className = 'custom-select-container' + (opts.dropDown ? ' drop-down' : '');
    wrapper.id = `custom-select-${selectId}`;

    const trigger = document.createElement('div');
    trigger.className = 'custom-select-trigger';
    trigger.setAttribute('role', 'button');
    trigger.tabIndex = 0;
    trigger.setAttribute('aria-haspopup', 'listbox');
    
    const triggerText = document.createElement('span');
    triggerText.className = 'custom-select-trigger-text';
    trigger.appendChild(triggerText);

    const arrow = document.createElement('div');
    arrow.className = 'custom-select-arrow';
    arrow.innerHTML = `<svg width="10" height="6" viewBox="0 0 10 6" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M1 1L5 5L9 1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    trigger.appendChild(arrow);

    wrapper.appendChild(trigger);

    const optionsContainer = document.createElement('div');
    optionsContainer.className = 'custom-select-options';
    if (opts.viewport) { optionsContainer.setAttribute('popover', 'manual'); optionsContainer.classList.add('agent-select-popover'); }
    optionsContainer.addEventListener('click', e => e.stopPropagation());
    wrapper.appendChild(optionsContainer);

    // Long lists (live /models of a gateway can hold hundreds of entries) get a
    // search field. It lives outside the rebuilt list so a refresh never steals
    // the focus while the user is typing. Where the select allows it, the typed
    // text can be used as a model ID directly.
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'custom-select-search';
    search.autocomplete = 'off';
    search.spellcheck = false;
    optionsContainer.appendChild(search);
    const list = document.createElement('div');
    list.className = 'custom-select-list';
    list.setAttribute('role', 'listbox');
    optionsContainer.appendChild(list);

    select.parentNode.insertBefore(wrapper, select.nextSibling);

    const allowsCustom = () => select.dataset.allowCustom === '1';
    const searchable = () => allowsCustom() || select.options.length > 10;

    function choose(value) {
        if (select.value !== value) {
            select.value = value;
            select.dispatchEvent(new Event('change', { bubbles: true }));
        }
        closeAllCustomSelects();
    }

    function optionRow(opt) {
        const div = document.createElement('div');
        div.className = 'custom-select-option';
        if (opt.dataset.action) div.classList.add('action');
        else if (opt.value === select.value) div.classList.add('selected');
        div.textContent = opt.textContent;
        div.dataset.value = opt.value;
        div.setAttribute('role', 'option');
        div.setAttribute('aria-selected', String(opt.value === select.value));
        div.tabIndex = 0;
        div.setAttribute('aria-disabled', String(opt.disabled));
        if (opt.disabled) { div.classList.add('disabled'); div.tabIndex = -1; }
        div.title = opt.title || opt.textContent;
        div.addEventListener('click', (e) => {
            e.preventDefault(); // A surrounding label must not synthesize a second click.
            e.stopPropagation();
            if (opt.disabled) return;
            if (opt.dataset.action) {
                closeAllCustomSelects();
                select.dispatchEvent(new CustomEvent('custom-select-action', { detail: opt.dataset.action }));
                return;
            }
            if (opt.value === '' && allowsCustom()) { search.focus(); return; }
            choose(opt.value);
        });
        div.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); div.click(); }
            if (e.key === 'Escape') { closeAllCustomSelects(); trigger.focus(); }
            if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
                e.preventDefault();
                const rows = [...list.querySelectorAll('.custom-select-option:not(.disabled)')];
                const index = rows.indexOf(div);
                const next = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : (index + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
                rows[next]?.focus();
            }
        });
        return div;
    }

    function renderList() {
        list.innerHTML = '';
        const query = search.value.trim().toLowerCase();
        const matches = (opt) => !query || opt.textContent.toLowerCase().includes(query) || opt.value.toLowerCase().includes(query);
        // Group headers come from <optgroup>; groups left empty by the filter
        // are skipped entirely.
        for (const child of Array.from(select.children)) {
            if (child.tagName === 'OPTGROUP') {
                const rows = Array.from(child.children).filter(opt => opt.tagName === 'OPTION' && (!query || !opt.dataset.action) && matches(opt));
                if (!rows.length) continue;
                const header = document.createElement('div');
                header.className = 'custom-select-group';
                header.textContent = child.label;
                list.appendChild(header);
                rows.forEach(opt => list.appendChild(optionRow(opt)));
            } else if (child.tagName === 'OPTION' && matches(child) && !(query && child.value === '')) {
                list.appendChild(optionRow(child));
            }
        }
        const typed = search.value.trim();
        if (allowsCustom() && typed && !Array.from(select.options).some(opt => opt.value === typed)) {
            const custom = document.createElement('div');
            custom.className = 'custom-select-option action';
            custom.tabIndex = 0;
            custom.setAttribute('role', 'option');
            custom.textContent = (state.language === 'en' ? 'Use model “{id}”' : 'Utiliser le modèle « {id} »').replace('{id}', typed);
            custom.addEventListener('click', e => {
                e.stopPropagation();
                const option = document.createElement('option');
                option.value = typed;
                option.textContent = typed;
                option.title = typed;
                select.appendChild(option);
                choose(typed);
            });
            list.appendChild(custom);
        }
        if (!list.children.length) {
            const empty = document.createElement('div');
            empty.className = 'custom-select-empty';
            empty.textContent = state.language === 'en' ? 'No match' : 'Aucun résultat';
            list.appendChild(empty);
        }
    }

    function updateOptions() {
        const selectedOption = select.options[select.selectedIndex];
        triggerText.textContent = selectedOption ? selectedOption.textContent : '';
        const fieldLabel = select.getAttribute('aria-label') || document.querySelector(`label[for="${CSS.escape(selectId)}"]`)?.textContent || [...(select.closest('label')?.childNodes || [])].find(node => node.nodeType === 3)?.textContent?.trim();
        const fallback = select.classList.contains('agent-role-select') ? (state.language === 'en' ? 'Role' : 'Rôle') : selectId === 'ai-model' ? (state.language === 'en' ? 'Provider' : 'Fournisseur') : selectId === 'ai-submodel' || select.classList.contains('agent-model-select') ? uiText('Modèle') : (state.language === 'en' ? 'Selection' : 'Choix');
        trigger.setAttribute('aria-label', `${opts.label || fieldLabel || fallback} : ${triggerText.textContent}`);
        trigger.setAttribute('aria-disabled', String(select.disabled));
        trigger.tabIndex = select.disabled ? -1 : 0;
        trigger.title = selectedOption ? (selectedOption.title || selectedOption.textContent || '') : '';
        search.hidden = !searchable();
        search.placeholder = allowsCustom()
            ? (state.language === 'en' ? 'Search or type a model ID…' : 'Rechercher ou saisir un ID…')
            : (state.language === 'en' ? 'Search…' : 'Rechercher…');
        renderList();
    }

    search.addEventListener('input', renderList);
    search.addEventListener('keydown', e => {
        if (e.key === 'Escape') { closeAllCustomSelects(); trigger.focus(); return; }
        if (e.key === 'Enter') {
            e.preventDefault();
            list.querySelector('.custom-select-option')?.click();
        }
        if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('.custom-select-option')?.focus(); }
    });

    // Keep the open list inside the panel that holds it: those panels clip
    // their overflow, and a list sticking out made the whole chat view scroll
    // sideways. Right-anchor when the right edge would overflow, then narrow.
    function fitDropdown() {
        if (opts.viewport) {
            const rect = trigger.getBoundingClientRect();
            const width = Math.min(Math.max(rect.width, selectId === 'lang-select' ? 160 : 240), innerWidth - 24);
            const below = innerHeight - rect.bottom - 16;
            const height = Math.min(300, Math.max(below, rect.top - 16));
            Object.assign(optionsContainer.style, { position: 'fixed', margin: '0', width: width + 'px', minWidth: '0', maxHeight: height + 'px', left: Math.max(12, Math.min(rect.left, innerWidth - width - 12)) + 'px', right: 'auto', bottom: 'auto', top: (below >= Math.min(300, optionsContainer.scrollHeight) ? rect.bottom + 6 : Math.max(12, rect.top - Math.min(height, optionsContainer.scrollHeight) - 6)) + 'px' });
            return;
        }
        const style = optionsContainer.style;
        style.left = ''; style.right = ''; style.maxWidth = '';
        const holder = wrapper.closest('.ai-view, .settings-pane, .modal-content') || document.documentElement;
        const bounds = holder.getBoundingClientRect();
        const right = Math.min(bounds.right, window.innerWidth) - 6;
        const left = Math.max(bounds.left, 0) + 6;
        let rect = optionsContainer.getBoundingClientRect();
        if (rect.right > right) { style.left = 'auto'; style.right = '0'; rect = optionsContainer.getBoundingClientRect(); }
        if (rect.left < left) style.maxWidth = `${Math.max(160, Math.floor(rect.right - left))}px`;
    }

    trigger.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (select.disabled) return;
        const isOpen = wrapper.classList.contains('open');
        closeAllCustomSelects();
        if (!isOpen) {
            wrapper.classList.add('open');
            if (opts.viewport) { fitDropdown(); optionsContainer.showPopover?.(); }
            if (search.value) { search.value = ''; renderList(); }
            fitDropdown();
            if (!search.hidden) search.focus({ preventScroll: true });
            // Scroll the list only: scrollIntoView would also scroll the
            // clipped ancestors.
            const selected = list.querySelector('.selected');
            if (selected) list.scrollTop = Math.max(0, selected.offsetTop - list.clientHeight / 2 + selected.offsetHeight / 2);
        }
        trigger.setAttribute('aria-expanded', String(!isOpen));
    });
    trigger.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); trigger.click(); }
        if (e.key === 'Escape') { closeAllCustomSelects(); trigger.focus(); }
        if (['ArrowDown', 'ArrowUp'].includes(e.key) && !select.disabled) {
            e.preventDefault(); if (!wrapper.classList.contains('open')) trigger.click();
            const options = [...list.querySelectorAll('.custom-select-option:not(.disabled)')];
            (e.key === 'ArrowUp' ? options.at(-1) : options[0])?.focus();
        }
    });

    // Re-creating the dropdown for the same <select> must not stack observers
    // and listeners from the previous instance.
    if (typeof select._customSelectCleanup === 'function') select._customSelectCleanup();
    const observer = new MutationObserver(() => {
        updateOptions();
    });
    observer.observe(select, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    select.addEventListener('change', updateOptions);
    document.addEventListener('zaalis-language-changed', updateOptions);
    select._customSelectCleanup = () => {
        observer.disconnect();
        select.removeEventListener('change', updateOptions);
        document.removeEventListener('zaalis-language-changed', updateOptions);
    };

    select._customSelectRefresh = updateOptions;
    updateOptions();
}

function closeAllCustomSelects() {
    document.querySelectorAll('.custom-select-container').forEach(c => {
        c.classList.remove('open');
        c.querySelector('.agent-select-popover')?.hidePopover?.();
        c.querySelector('.custom-select-trigger')?.setAttribute('aria-expanded', 'false');
    });
}

document.addEventListener('click', () => {
    closeAllCustomSelects();
});

// Initialize on DOM load or immediately if ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
        createCustomSelect('ai-model');
        createCustomSelect('ai-submodel');
    });
} else {
    createCustomSelect('ai-model');
    createCustomSelect('ai-submodel');
}
