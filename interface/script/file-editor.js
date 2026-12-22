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

