// Session resume: at startup the IDE comes back as it was when it was closed.
//  - Chat/IDE window: project, Chat/Agents tab, both conversations, and the
//    editor window if it was open.
//  - Editor window: project and the open files with the active one.
// (The model, working mode and reasoning effort are resumed elsewhere.)
// Only paths and ids are kept here; conversations stay on the account's server.
(() => {
    'use strict';
    const editorSurface = new URLSearchParams(location.search).get('surface') === 'editor';
    const requestedFile = new URLSearchParams(location.search).get('file') || '';
    const KEY = editorSurface ? 'zaalis-session-editor' : 'zaalis-session';
    const BEAT = 'zaalis-editor-heartbeat';
    const BEAT_MS = 3000;
    const MAX_FILES = 30;
    const enabled = () => state.config.resumeSession !== false;
    let live = false;       // the snapshot only follows the UI once the restore is over
    let last = '';

    function read() {
        try {
            const snap = JSON.parse(localStorage.getItem(KEY) || 'null');
            return snap && snap.v === 1 ? snap : null;
        } catch { return null; }
    }
    // The editor window pings while it is open: a fresh ping means "open now".
    function editorIsOpen() {
        const at = Number(localStorage.getItem(BEAT) || 0);
        return Date.now() - at < BEAT_MS * 2.5;
    }
    function capture() {
        if (editorSurface) {
            return { v: 1, root: state.projectRoot || '', files: Object.keys(state.openFiles || {}).slice(0, MAX_FILES), active: state.activeFile || '' };
        }
        const tab = document.querySelector('.ai-tab.active');
        return {
            v: 1,
            root: state.projectRoot || '',
            tab: tab && tab.dataset.tab === 'agents' ? 'agents' : 'chat',
            chat: state.currentConvId || '',
            agents: state.currentAgentConvId || '',
            editor: editorIsOpen(),
        };
    }
    function save() {
        if (!live || !enabled()) return;
        const text = JSON.stringify(capture());
        if (text === last) return;
        last = text;
        try { localStorage.setItem(KEY, text); } catch { /* storage full or blocked */ }
    }
    function startSaving() {
        live = true;
        setInterval(save, 2500);
        window.addEventListener('pagehide', save);
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') save(); });
        if (editorSurface) {
            const beat = () => { try { localStorage.setItem(BEAT, String(Date.now())); } catch { /* ignore */ } };
            beat();
            setInterval(beat, BEAT_MS);
        }
    }

    // Before the project opens: bring back the last project path, when none is set yet.
    function prepare() {
        const snap = enabled() ? read() : null;
        if (snap && snap.root && !state.projectRoot) state.projectRoot = snap.root;
    }

    // After the project is open. Never throws: a missing file or a deleted chat
    // simply stays closed, and a broken snapshot never stops the IDE from starting.
    async function resume(opening) {
        try {
            const snap = enabled() ? read() : null;
            if (snap) {
                try { await opening; } catch { /* the project could not open: files are skipped below */ }
                if (editorSurface) await resumeEditor(snap); else await resumeChat(snap);
            }
        } catch { /* see above */ }
        startSaving();
    }
    async function resumeChat(snap) {
        for (const [kind, id] of [['chat', snap.chat], ['agents', snap.agents]]) {
            const store = kind === 'chat' ? state.conversations : state.agentConversations;
            if (id && Array.isArray(store) && store.some((conv) => conv.id === id)) {
                try { await loadConversation(kind, id); } catch { /* keep the empty chat */ }
            }
        }
        if (snap.tab === 'agents') document.querySelector('.ai-tab[data-tab="agents"]')?.click();
        // The editor window comes back too, only inside the desktop shell (a browser would block the popup).
        if (snap.editor && snap.root && window.zaalisNativeCapabilities?.browser && window.chrome?.webview && !editorIsOpen()) {
            const editor = readEditorSnapshot();
            const query = new URLSearchParams({ root: snap.root, file: editor && editor.root === snap.root ? editor.active || '' : '' }).toString();
            window.chrome.webview.postMessage('open-editor:' + query);
        }
    }
    function readEditorSnapshot() {
        try { const value = JSON.parse(localStorage.getItem('zaalis-session-editor') || 'null'); return value && value.v === 1 ? value : null; } catch { return null; }
    }
    async function resumeEditor(snap) {
        if (!snap.root || state.projectRoot !== snap.root) return;
        for (const file of Array.isArray(snap.files) ? snap.files : []) {
            if (typeof file !== 'string' || !file || state.openFiles[file]) continue;
            try { await window.openFile(file, file.split(/[\\/]/).pop()); } catch { /* moved or deleted */ }
        }
        // A file asked for explicitly (opened from the chat) wins over the saved one.
        const show = requestedFile && state.openFiles[requestedFile] ? requestedFile : snap.active;
        if (show && state.openFiles[show] && typeof switchToFile === 'function') switchToFile(show);
    }

    window.ZaalisSession = { prepare, resume, save };
})();
