// ==========================================================
//  CONVERSATION HISTORY
// ==========================================================
// History config per kind: 'chat' (single) vs 'agents' (multi-agent).
const HIST = {
    chat: {
        store: 'conversations', current: 'currentConvId',
        container: '#chat-messages', list: '#history-list', tab: 'chat',
        defaultKey: 'chat-default-msg', defaultMsg: uiText('Sélectionnez un modèle et posez votre question.')
    },
    agents: {
        store: 'agentConversations', current: 'currentAgentConvId',
        container: '#agents-log', list: '#history-list-agents', tab: 'agents',
        defaultKey: 'agents-log-default', defaultMsg: uiText('Activez le Mode Agents et envoyez une tache.')
    }
};

// Display name of the open project (last path segment) — used to group
// conversations by project in the mobile remote view. null when no project.
function projectLabel() {
    if (!state.projectRoot) return null;
    const parts = String(state.projectRoot).replace(/[\\/]+$/, '').split(/[\\/]/);
    return parts[parts.length - 1] || null;
}

const PERSISTED_MSG_CLASSES = [
    'deep-search-host',
    'has-image',
    'live-agent-body',
    'max-reasoning-text'
];
function persistedBodyClasses(body) {
    if (!body) return [];
    return PERSISTED_MSG_CLASSES.filter((cls) => body.classList.contains(cls));
}
function shouldPersistRichHTML(body, entry) {
    if (!body || entry.type === 'user') return false;
    return body.classList.contains('deep-search-host') ||
        body.classList.contains('has-image') ||
        !!body.querySelector('.tl-flow, .deep-search-flow, .md, .thinking-details, .response-text, .stream-target, .ghost-tool-group, .generated-image, a[href], details.file-card');
}

function safeSavedHTML(html) {
    const template = document.createElement('template');
    template.innerHTML = String(html || '');
    const forbidden = 'script,iframe,object,embed,form,meta,link,base,style';
    template.content.querySelectorAll(forbidden).forEach(node => node.remove());
    template.content.querySelectorAll('*').forEach(node => {
        for (const attr of [...node.attributes]) {
            const name = attr.name.toLowerCase();
            if (name.startsWith('on') || name === 'style' || name === 'srcdoc' ||
                ((name === 'href' || name === 'src') && !/^(https?:\/\/|\/api\/favicon\?domain=|data:image\/(?:png|jpeg|gif|webp);base64,)/i.test(attr.value))) node.removeAttribute(attr.name);
        }
    });
    return template.innerHTML;
}

function saveConversation(kind = 'chat', immediate = false) {
    const cfg = HIST[kind];
    const data = [];
    $(cfg.container).querySelectorAll('.msg').forEach(m => {
        const label = m.querySelector('.msg-label');
        const body = m.querySelector('.msg-body');
        const img = body && body.querySelector('.generated-image');
        if (body?.classList.contains('remote-running')) return; // live status, not history
        // Checkpoint only complete Markdown segments. Live actions, timers and
        // unfinished code fences must never be restored as a running turn.
        if (body?.classList.contains('tl-running')) {
            const text = body.dataset.markdownSource;
            if (text) data.push({ label: label?.textContent, type: 'ai', text, markdown: text, interrupted: true });
            return;
        }
        const entry = {
            label: label ? label.textContent : null,
            // A timeline's text is its reply, not the labels of its action lines.
            text: body ? (body.dataset.markdownSource ?? body.textContent) : '',
            type: m.classList.contains('msg-system') ? 'system' : m.classList.contains('msg-user') ? 'user' : 'ai'
        };
        if (m.dataset.remoteId) entry.remoteId = m.dataset.remoteId;
        const classes = persistedBodyClasses(body);
        if (classes.length) entry.bodyClasses = classes;
        if (body?.classList.contains('live-agent-body')) entry.activity = true;
        if (body?.dataset.markdownSource) entry.markdown = body.dataset.markdownSource;
        if (shouldPersistRichHTML(body, entry)) {
            const snapshot = body.querySelector('.collab-retry') ? body.cloneNode(true) : body;
            if (snapshot !== body) snapshot.querySelectorAll('.collab-retry').forEach(button => button.remove());
            entry.html = snapshot.innerHTML;
        }
        // Persist generated images so they survive a reload of the conversation.
        if (img) entry.image = { url: img.getAttribute('src'), alt: img.getAttribute('alt') || '' };
        data.push(entry);
    });

    if (data.length <= 1) return; // only the default system message

    const title = data.find(d => d.type === 'user')?.text?.substring(0, 40) || 'Conversation';
    const project = projectLabel();          // folder name (mobile groups by it)
    const projectPath = state.projectRoot || null;  // full path, lets us re-open it
    const listArr = state[cfg.store];
    const previous = listArr.find(item => item.id === state[cfg.current]);
    const transcriptChanged = !previous || JSON.stringify(previous.messages) !== JSON.stringify(data);
    let curId = state[cfg.current];

    if (!curId) {
        curId = Date.now().toString();
        state[cfg.current] = curId;
        const queue = kind === 'agents' ? pendingAgentQueue : pendingChatQueue;
        if (queue.length && queue.owner === null) queue.owner = curId;
        listArr.push({ id: curId, title, date: new Date().toLocaleDateString(), project, projectPath, messages: data });
    } else {
        const conv = listArr.find(c => c.id === curId);
        if (conv) {
            conv.messages = data;
            if (!conv.project && project) conv.project = project;
            if (!conv.projectPath && projectPath) conv.projectPath = projectPath;
            if (!conv.title || conv.title === 'Conversation') conv.title = title;
        }
        else listArr.push({ id: curId, title, date: new Date().toLocaleDateString(), project, projectPath, messages: data });
    }

    // Migrate an older conversation when it is saved from the active IDE view.
    // Its first messenger link then inherits the visible model/team configuration.
    const savedConversation = listArr.find(c => c.id === curId);
    if (savedConversation && transcriptChanged) savedConversation.contentUpdatedAt = Date.now();
    if (savedConversation && !savedConversation.execution) {
        const execution = { language: state.language, permissionMode: state.permissionMode, reasoningLevel: state.reasoningLevel };
        if (kind === 'chat') {
            execution.model = document.getElementById('ai-model').value;
            execution.submodel = document.getElementById('ai-submodel').value;
        } else {
            const selected = activeTeamMembers().map(({ agent, role, submodel }) => ({ agent, role, submodel }));
            if (selected.length >= 2 && selected.every(a => a.submodel)) {
                const labels = Object.fromEntries([...document.getElementById('ai-model').options].map(o => [o.value, o.textContent]));
                execution.team = buildRustAgentTeam(selected, labels, state.language);
            }
        }
        if (execution.model || execution.team) savedConversation.execution = execution;
    }

    window.ZaalisWorkspace?.flushConversation(kind);
    persistChats(kind, immediate);
    renderHistory();
}

// Last server snapshot per kind — drives the live history sync below so we only
// re-render when conversations actually changed (and ignore our own writes).
const _chatSnap = { chat: '', agents: '' };

// Save a kind's conversations to the server (debounced, per kind).
const _persistTimers = {};
function persistChats(kind = 'chat', immediate = false) {
    const cfg = HIST[kind];
    clearTimeout(_persistTimers[kind]);
    const write = () => {
        // Our own write becomes the next expected server state — don't let the
        // live sync treat it as an external change and re-render needlessly.
        _chatSnap[kind] = JSON.stringify(state[cfg.store] || []);
        fetch('/api/chats', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind, conversations: state[cfg.store] })
        }).catch(() => {});
    };
    // Send the terminal state before the user can close during the debounce.
    if (immediate) write();
    else _persistTimers[kind] = setTimeout(write, 400);
}

// Load both histories (chat + agents) from the server.
async function loadUserChats() {
    for (const kind of ['chat', 'agents']) {
        try {
            const res = await fetch('/api/chats?kind=' + kind);
            if (res.ok) {
                state[HIST[kind].store] = await res.json();
                _chatSnap[kind] = JSON.stringify(state[HIST[kind].store] || []);
            }
        } catch { /* unavailable: the previous state is kept */ }
    }
    renderHistory();
    // Push the locally-stored recent projects to the account so the mobile
    // remote's "Projets" list mirrors what the desktop has opened.
    if (typeof syncRecentProjects === 'function') {
        const local = (typeof getRecentProjects === 'function') ? getRecentProjects() : [];
        if (local.length) syncRecentProjects(local);
    }
    startChatSync();
}

// ----------------------------------------------------------------------------
// LIVE HISTORY SYNC — reflect conversations created elsewhere (e.g. the phone
// remote) in the desktop history in (near) real time, without relaunching.
// ----------------------------------------------------------------------------
let _chatSyncTimer = null;
function startChatSync() {
    if (_chatSyncTimer) return;
    _chatSyncTimer = setInterval(syncChatsFromServer, 4000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncChatsFromServer(); });
}

async function syncChatsFromServer() {
    if (document.hidden) return;
    if (chatAbort || agentTaskRunning) return; // never mutate the stores while a request is in flight
    let changed = false;
    let refreshActive = null;
    for (const kind of ['chat', 'agents']) {
        const cfg = HIST[kind];
        try {
            const res = await fetch('/api/chats?kind=' + kind);
            if (!res.ok) continue;
            const server = await res.json();
            const snap = JSON.stringify(Array.isArray(server) ? server : []);
            if (snap === _chatSnap[kind]) continue; // unchanged since last seen
            _chatSnap[kind] = snap;
            const oldActive = state[cfg.store].find(c => c.id === state[cfg.current]);
            const remoteActive = server.find(c => c.id === state[cfg.current]);
            if (remoteActive?.remoteRevision && remoteActive.remoteRevision !== oldActive?.remoteRevision && document.getElementById('view-' + cfg.tab)?.classList.contains('active')) refreshActive = [kind, state[cfg.current]];
            state[cfg.store] = mergeConversations(state[cfg.store] || [], Array.isArray(server) ? server : [], state[cfg.current]);
            changed = true;
        } catch { /* unavailable: the previous state is kept */ }
    }
    if (changed) renderHistory();
    if (refreshActive) await loadConversation(...refreshActive);
}

// Server is the source of truth across devices, but keep the local copy of the
// conversation currently open (it may hold messages not yet persisted) and any
// local conversation the server doesn't know about yet (just started here).
function mergeConversations(local, server, curId) {
    const localById = new Map(local.map(c => [c.id, c]));
    const serverIds = new Set(server.map(c => c.id));
    const merged = server.map(c => (c.id === curId && localById.has(curId) && (!c.remoteRevision || c.remoteRevision === localById.get(curId).remoteRevision)) ? localById.get(curId) : c);
    local.forEach(c => { if (!serverIds.has(c.id)) merged.push(c); });
    return merged;
}

// Restore a saved conversation into its view (chat or agents).
async function loadConversation(kind, id) {
    const cfg = HIST[kind];
    const conv = state[cfg.store].find(c => c.id === id);
    if (!conv) return;
    if (chatAbort || agentTaskRunning) { toast('Arrêtez la réponse en cours avant de changer de conversation.'); return; }
    if (pendingChatQueue.length || pendingAgentQueue.length) { toast('Retirez les messages en attente avant de changer de conversation.'); return; }
    window.dispatchEvent(new Event('zaalis-conversation-change'));

    // Link the chat to its project: re-open the folder it belongs to (or drop the
    // project for a classic "no project" chat) so the AI keeps the right context.
    if (await applyConversationProject(conv) === false) return;
    state[cfg.current] = id;

    const container = $(cfg.container);
    container.innerHTML = '';
    (conv.messages || []).forEach(m => {
        const hasRichHtml = m.html && m.type !== 'user';
        const body = addMsg(container, m.type, m.label, hasRichHtml ? safeSavedHTML(m.html) : (m.text || ''), !!hasRichHtml);
        if (m.remoteId) body.closest('.msg').dataset.remoteId = m.remoteId;
        if (m.markdown && m.type === 'ai') body.dataset.markdownSource = m.markdown;
        if (hasRichHtml && body.querySelector('.tl-flow')) {
            body.classList.add('tl-body');
            body.closest('.msg').classList.add('tl-msg');
            const duration = body.querySelector('.tl-head-text');
            if (duration) duration.textContent = duration.textContent.replace(/^(A travaillé pendant |Worked for )/, '');
        } else if (m.activity || body.querySelector('.live-agent-activity')) {
            body.classList.add('live-agent-body');
            body.closest('.msg').classList.add('live-agent-msg');
            body.querySelectorAll('details').forEach(detail => detail.removeAttribute('open'));
        } else if (!hasRichHtml && m.type === 'ai' && !m.image) {
            // Older histories kept only text. Restore formatting without treating
            // user content as HTML, and fold old flattened tool transcripts.
            if (/^\s*(Analyse termin[eé]e en|Analysis complete in)/.test(m.text || '')) {
                body.innerHTML = `<details class="ghost-tool-group"><summary>${state.language === 'en' ? 'Previous tool activity' : 'Activité des outils sauvegardée'}</summary><pre class="ghost-tool-pre">${escapeHTML(m.text || '')}</pre></details>`;
                body.classList.add('live-agent-body');
                body.closest('.msg').classList.add('live-agent-msg');
            } else body.innerHTML = formatAIResponse(m.markdown || m.text || '');
        }
        if (m.interrupted && m.type === 'ai') {
            const notice = document.createElement('div');
            notice.className = 'tl-error';
            notice.textContent = state.language === 'en' ? 'Interrupted.' : 'Interrompu.';
            body.append(notice);
        }
        (Array.isArray(m.bodyClasses) ? m.bodyClasses : []).forEach((cls) => {
            if (PERSISTED_MSG_CLASSES.includes(cls)) body.classList.add(cls);
        });
        if (!hasRichHtml && m.image && m.image.url) {
            body.innerHTML = imageBubble(m.image.url, m.image.alt || '');
            body.classList.add('has-image');
        }
    });
    if (conv.remoteRunning) addMsg(container, 'system', null, state.language === 'en'
        ? `Zaalis is answering the request sent from ${conv.remoteRunning === 'whatsapp' ? 'WhatsApp' : 'Telegram'}…`
        : `Zaalis répond à la demande envoyée depuis ${conv.remoteRunning === 'whatsapp' ? 'WhatsApp' : 'Telegram'}…`).classList.add('remote-running');
    forceScrollBottom(container, false);

    // Rebuild the API memory for the chat from its messages. For images we keep
    // a short text placeholder instead of the heavy base64 data URL.
    if (kind === 'chat') {
        state.chatHistory = Array.isArray(conv.apiHistory) ? conv.apiHistory.map(item => ({ ...item })) : (conv.messages || [])
            .filter(m => m.type === 'user' || (m.type === 'ai' && !m.activity && !/^\s*(Analyse termin[eé]e en|Analysis complete in)/.test(m.text || '')))
            .map(m => ({
                role: m.type === 'user' ? 'user' : 'assistant',
                content: m.image
                    ? (m.image.alt ? `[Image générée : ${m.image.alt}]` : '[Image générée]')
                    : (m.text || '')
            }));
        state.contextTokens = Number(conv.contextTokens) || 0;
        state.contextMeasured = state.contextTokens > 0;
        updateTokenMeter();
    }

    $$('.ai-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === cfg.tab));
    $$('.ai-view').forEach(v => v.classList.toggle('active', v.id === 'view-' + cfg.tab));

    renderHistory();
}

// ==========================================================
//  HISTORY — chats grouped by the project they belong to
// ==========================================================
const NO_PROJECT_KEY = '\u0000noproject';   // sentinel group for classic chats
const historyExpanded = {};                  // `${kind}|${groupKey}` -> expanded?

function noProjectLabel() {
    const lang = state.language || 'fr';
    return TRANSLATIONS[lang]['history-no-project'] || uiText('Aucun projet');
}

// Resolve a project folder NAME back to its full path via the recent list.
function recentPathByName(name) {
    if (!name) return null;
    const recent = (typeof getRecentProjects === 'function') ? getRecentProjects() : [];
    for (const p of recent) {
        const seg = String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
        if (seg === name) return p;
    }
    return null;
}

// Switch the open project so a loaded/continued chat matches its folder.
async function applyConversationProject(conv) {
    if (!conv) return false;
    if (!conv.project && !conv.projectPath) {   // classic chat -> no project
        if (state.projectRoot && typeof clearProject === 'function') {
            clearProject({ preserveConversation: true });
        }
        return true;
    }
    const target = conv.projectPath || recentPathByName(conv.project);
    if (target && target !== state.projectRoot && typeof openProject === 'function') {
        return await openProject(target, false, { preserveConversation: true });
    }
    return !!target;
}

async function applyWorkspaceSelection(selection, conv) {
    if (!selection?.root) return;
    const opened = await openProject(selection.root, true, { preserveConversation: true });
    if (!opened) return;
    if (conv) {
        conv.projectPath = selection.root;
        conv.project = projectLabel();
        conv.sessionId = null; // next turn creates a sandbox for the new folder
    }
    if (selection.terminalId) {
        await attachIntegratedTerminal(selection.terminalId);
        window.ZaalisWorkspace?.setPanel('terminal');
    }
}

// The AI tab currently shown (chat | agents) drives which conversations show.
function activeKind() {
    const t = document.querySelector('.ai-tab.active');
    return (t && t.dataset.tab === 'agents') ? 'agents' : 'chat';
}

function renderProjectPanelHistory(kind = activeKind()) {
    const cfg = HIST[kind];
    const list = $(cfg.list);
    if (!list) return;

    const lang = state.language || 'fr';
    if (!state.projectRoot) {
        list.innerHTML = `<div class="history-empty" data-i18n="history-empty">${TRANSLATIONS[lang]['history-empty'] || uiText('Aucune conversation')}</div>`;
        return;
    }

    const folderName = projectLabel();
    const convs = (typeof conversationsForProject === 'function')
        ? conversationsForProject(state.projectRoot, folderName, kind).filter(c => !c.archived)
        : (state[cfg.store] || []).filter(c => c.project === folderName && !c.archived);

    if (!convs.length) {
        list.innerHTML = `<div class="history-empty" data-i18n="history-empty">${TRANSLATIONS[lang]['history-empty'] || uiText('Aucune conversation')}</div>`;
        return;
    }

    list.innerHTML = '';
    convs.forEach(conv => {
        const row = document.createElement('div');
        row.className = 'convo-item' + (conv.id === state[cfg.current] ? ' active' : '');
        row.title = conv.date || '';

        const titleEl = document.createElement('span');
        titleEl.className = 'convo-title';
        titleEl.textContent = conv.title;
        titleEl.addEventListener('click', () => loadConversation(kind, conv.id));

        row.appendChild(titleEl);
        row.addEventListener('click', event => { if (event.target === row) loadConversation(kind, conv.id); });
        list.appendChild(row);
    });
}

function renderHistory() {
    if (!state.projectRoot) {
        if (typeof loadFileTree === 'function') {
            loadFileTree();
        }
        renderProjectPanelHistory('chat');
        renderProjectPanelHistory('agents');
        if (typeof renderSidebarConversations === 'function') renderSidebarConversations();
        window.ZaalisWorkspace?.refresh();
        return;
    }
    if (typeof initRecentProjects === 'function') {
        initRecentProjects();
    }
    renderProjectPanelHistory('chat');
    renderProjectPanelHistory('agents');
    if (typeof renderSidebarConversations === 'function') renderSidebarConversations();
    window.ZaalisWorkspace?.refresh();
}

// Start a brand-new conversation for the given kind (in the current context).
function newConversation(kind = 'chat') {
    if (chatAbort || agentTaskRunning || pendingChatQueue.length || pendingAgentQueue.length) { toast('Arrêtez la réponse et retirez les messages en attente avant de créer une conversation.'); return; }
    window.dispatchEvent(new Event('zaalis-conversation-change'));
    const cfg = HIST[kind];
    const lang = state.language || 'fr';
    state[cfg.current] = null;
    $(cfg.container).innerHTML = '';
    addMsg($(cfg.container), 'system', null, TRANSLATIONS[lang][cfg.defaultKey] || cfg.defaultMsg);
    if (kind === 'chat') { state.chatHistory = []; resetContextMeasure(); updateTokenMeter(); }
    renderHistory();
}

// Delete a saved conversation (after confirmation).
async function deleteConversation(kind, id) {
    const cfg = HIST[kind];
    const lang = state.language || 'fr';
    if (state[cfg.current] === id && (kind === 'chat' ? chatAbort : agentTaskRunning)) {
        toast(lang === 'en' ? 'Stop the running task before deleting this chat.' : 'Arrêtez la tâche en cours avant de supprimer ce chat.');
        return;
    }
    const conv = state[cfg.store].find(c => c.id === id);
    const title = conv ? conv.title : '';
    const ok = await customConfirm(`"${title}"`, {
        title: lang === 'en' ? 'Delete this conversation?' : 'Supprimer cette conversation ?',
        okText: lang === 'en' ? 'Delete' : 'Supprimer',
        danger: true
    });
    if (!ok) return;
    try {
        const response = await fetch(`/api/conversations/${encodeURIComponent(id)}?kind=${encodeURIComponent(kind)}`, { method: 'DELETE' });
        if (!response.ok) throw new Error((await response.json()).error || `HTTP ${response.status}`);
    } catch (error) { toast(error.message); return; }
    state[cfg.store] = state[cfg.store].filter(c => c.id !== id);
    if (state[cfg.current] === id) {
        state[cfg.current] = null;
        $(cfg.container).innerHTML = '';
        addMsg($(cfg.container), 'system', null, TRANSLATIONS[lang][cfg.defaultKey] || cfg.defaultMsg);
        if (kind === 'chat') { state.chatHistory = []; resetContextMeasure(); updateTokenMeter(); }
    }
    persistChats(kind);
    renderHistory();
}

async function deleteProjectConversations(projectPath) {
    const lang = state.language || 'fr';
    const folderName = String(projectPath || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    const items = ['chat', 'agents'].flatMap(kind => (typeof conversationsForProject === 'function' ? conversationsForProject(projectPath, folderName, kind) : []).map(conv => ({ kind, conv })));
    for (const { kind, conv } of items) {
        if (state[HIST[kind].current] === conv.id && (kind === 'chat' ? chatAbort : agentTaskRunning)) {
            toast(lang === 'en' ? 'Stop the running task before deleting this project.' : 'Arrêtez la tâche en cours avant de supprimer ce projet.');
            return false;
        }
    }
    for (const { kind, conv } of items) {
        try {
            const response = await fetch(`/api/conversations/${encodeURIComponent(conv.id)}?kind=${encodeURIComponent(kind)}`, { method: 'DELETE' });
            if (!response.ok) throw new Error((await response.json()).error || `HTTP ${response.status}`);
        } catch (error) { toast(error.message); return false; }
        const cfg = HIST[kind];
        state[cfg.store] = (state[cfg.store] || []).filter(item => item.id !== conv.id);
        if (state[cfg.current] === conv.id) {
            state[cfg.current] = null;
            const box = $(cfg.container);
            if (box) { box.innerHTML = ''; addMsg(box, 'system', null, TRANSLATIONS[lang][cfg.defaultKey] || cfg.defaultMsg); }
            if (kind === 'chat') { state.chatHistory = []; resetContextMeasure(); updateTokenMeter(); }
        }
        persistChats(kind);
    }
    renderHistory();
    return true;
}

const newChatBtn = $('#new-chat-btn');
if (newChatBtn) newChatBtn.addEventListener('click', () => newConversation('chat'));
const newChatBtnAgents = $('#new-chat-btn-agents');
if (newChatBtnAgents) newChatBtnAgents.addEventListener('click', () => newConversation('agents'));

