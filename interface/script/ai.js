// ==========================================================
//  PERMISSION MODE
// ==========================================================
// One family, one optical weight: shield -> shield+bolt -> bolt.  These must
// stay identical to the .mode-item-icon paths in index.html, otherwise the
// button and the dropdown show two different icons for the same mode.
const MODE_ICONS = {
    plan: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13M8 12h13M8 18h13"/><path d="m2 6 1 1 2-2m-3 7 1 1 2-2m-3 7 1 1 2-2"/></svg>`,
    supervised: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`,
    semi: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M13 8.5 10 13h4l-3 4.5"/></svg>`,
    auto: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 5 14h6l-2 8 8-12h-6z"/></svg>`,
    bypass: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/></svg>`
};

// "Ignorer les permissions" gives the agent the whole machine: it is only
// switched on after an explicit, red confirmation.
async function confirmBypassMode() {
    const en = state.language === 'en';
    return customConfirm(en
        ? 'The AI gets full access to everything. It can read, change and delete any file on this PC (including sensitive ones), run any command and go into any folder, with no confirmation at all. A mistake can be irreversible.'
        : 'L’IA aura un accès total à tout. Elle pourra lire, modifier et supprimer n’importe quel fichier de ce PC (y compris les fichiers sensibles), lancer n’importe quelle commande et aller dans n’importe quel dossier, sans aucune confirmation. Une erreur peut être irréversible.',
        { title: en ? 'Ignore permissions' : 'Ignorer les permissions', okText: en ? 'Continue' : 'Continuer', cancelText: en ? 'Cancel' : 'Annuler', danger: true });
}

function setPermissionMode(mode, persist = true) {
    if (!['plan', 'supervised', 'semi', 'auto', 'bypass'].includes(mode)) return;
    state.permissionMode = mode;
    // Full access is never the remembered default: it lasts until the app closes.
    if (mode !== 'bypass') state.config.defaultPermissionMode = mode;
    saveState();
    syncModeSelectorUI();
    const setting = $('#settings-default-permission-select');
    if (setting && mode !== 'bypass') setting.value = mode;
    if (persist) {
        fetch('/api/preferences', {
            method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ permissionMode: mode })
        }).then(response => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
        }).catch(() => showToast(uiText('Préférence'), uiText('Le mode reste actif, mais sa sauvegarde sur le compte a échoué.'), { icon: '!' }));
    }
}

async function loadPermissionPreference() {
    try {
        const response = await fetch('/api/preferences');
        if (!response.ok) return;
        const preference = await response.json();
        // The server holds the channel (it gates beta features): the interface
        // follows it. A beta choice made before the server knew it is sent once.
        if (preference.updateChannel === null && state.config.updateChannel === 'beta') {
            const synced = await fetch('/api/preferences', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ updateChannel: 'beta' }) }).catch(() => null);
            if (synced && synced.ok && typeof loadCompatProviders === 'function') loadCompatProviders();
        } else if (['stable', 'beta'].includes(preference.updateChannel) && state.config.updateChannel !== preference.updateChannel) {
            state.config.updateChannel = preference.updateChannel;
            saveState();
            const channel = document.getElementById('settings-channel-select');
            if (channel) { channel.value = preference.updateChannel; channel._customSelectRefresh?.(); }
        }
        if (['plan', 'supervised', 'semi', 'auto'].includes(preference.permissionMode)) {
            setPermissionMode(preference.permissionMode, false);
        } else {
            setPermissionMode('supervised', false);
        }
    } catch { /* Local preference still works while the account is offline. */ }
}

function setupModeSelector(btnId, menuId) {
    const btn = $('#' + btnId);
    const menu = $('#' + menuId);
    if (!btn || !menu) return;

    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        $$('.mode-dropdown.open').forEach(m => { if (m !== menu) m.classList.remove('open'); });
        $$('.attach-menu.open').forEach(m => m.classList.remove('open'));
        menu.classList.toggle('open');
    });

    menu.querySelectorAll('.mode-item').forEach(item => {
        item.addEventListener('click', async (e) => {
            e.stopPropagation();
            const perm = item.dataset.perm;
            if (perm === 'bypass' && state.permissionMode !== 'bypass') {
                menu.classList.remove('open');
                if (!await confirmBypassMode()) return;
            }
            setPermissionMode(perm);
            
            // Sync all selectors (chat + agents)
            $$('.mode-dropdown').forEach(m => {
                m.querySelectorAll('.mode-item').forEach(mi => {
                    mi.classList.toggle('active', mi.dataset.perm === perm);
                });
            });

            // Update labels on the buttons
            const titleEl = item.querySelector('.mode-item-title');
            const labelText = titleEl.textContent;
            const itemI18n = titleEl.getAttribute('data-i18n');
            $$('.mode-select-label').forEach(lbl => {
                lbl.textContent = labelText;
                if (itemI18n) {
                    lbl.setAttribute('data-i18n', itemI18n);
                } else {
                    lbl.removeAttribute('data-i18n');
                }
            });

            // Toggle orange class and dynamic icons on the mode selector buttons
            $$('.mode-select-btn').forEach(b => {
                b.classList.toggle('orange', perm === 'auto');
                b.classList.toggle('red', perm === 'bypass');
                const svgIcon = b.querySelector('svg:not(.chevron)');
                if (svgIcon && MODE_ICONS[perm]) {
                    svgIcon.outerHTML = MODE_ICONS[perm];
                }
            });

            menu.classList.remove('open');
            if (typeof updatePermissionBadge === 'function') updatePermissionBadge();
        });
    });
}

function syncModeSelectorUI() {
    const perm = state.permissionMode || 'supervised';
    
    // Sync active classes
    $$('.mode-dropdown').forEach(m => {
        m.querySelectorAll('.mode-item').forEach(mi => {
            mi.classList.toggle('active', mi.dataset.perm === perm);
        });
    });

    // Update labels on the buttons
    const activeItem = document.querySelector(`.mode-dropdown .mode-item[data-perm="${perm}"]`);
    if (activeItem) {
        const titleEl = activeItem.querySelector('.mode-item-title');
        if (titleEl) {
            const labelText = titleEl.textContent;
            const itemI18n = titleEl.getAttribute('data-i18n');
            $$('.mode-select-label').forEach(lbl => {
                lbl.textContent = labelText;
                if (itemI18n) {
                    lbl.setAttribute('data-i18n', itemI18n);
                } else {
                    lbl.removeAttribute('data-i18n');
                }
            });
        }
    }

    // Toggle orange class and dynamic icons on the mode selector buttons
    $$('.mode-select-btn').forEach(b => {
        b.classList.toggle('orange', perm === 'auto');
        b.classList.toggle('red', perm === 'bypass');
        const svgIcon = b.querySelector('svg:not(.chevron)');
        if (svgIcon && MODE_ICONS[perm]) {
            svgIcon.outerHTML = MODE_ICONS[perm];
        }
    });
    if (typeof updatePermissionBadge === 'function') updatePermissionBadge();
}

// Initialize Mode Selectors
setupModeSelector('chat-mode-btn', 'chat-mode-menu');
setupModeSelector('agents-mode-btn', 'agents-mode-menu');
syncModeSelectorUI();

// Desktop control is deliberately opt-in for the current task. It is not
// persisted, so reopening the IDE never silently restores control of the PC.
state.computerControl = false;
function syncComputerControlUI() {
    $$('.computer-control-btn').forEach(btn => {
        btn.setAttribute('aria-pressed', state.computerControl ? 'true' : 'false');
        btn.title = state.computerControl
            ? uiText('Contrôle du PC activé pour cette tâche (cliquer pour couper)')
            : uiText('Activer le contrôle explicite du PC pour cette tâche');
    });
}
$$('.computer-control-btn').forEach(btn => btn.addEventListener('click', () => {
    state.computerControl = !state.computerControl;
    syncComputerControlUI();
    toast(state.computerControl ? uiText('Contrôle du PC activé : l’IA doit inspecter avant et après ses actions.') : uiText('Contrôle du PC désactivé.'));
}));
syncComputerControlUI();

// Approval modal
let pendingApproval = null;
const approvalQueue = [];

function showNextApproval() {
    if (pendingApproval || !approvalQueue.length) return;
    pendingApproval = approvalQueue.shift();
    window.ZaalisInlineApproval?.prepare();
    $('#approval-desc').textContent = pendingApproval.description;
    $('#approval-content').textContent = pendingApproval.content;
    const plan = !!pendingApproval.plan;
    $('#plan-feedback-label').classList.toggle('hidden', !plan);
    $('#plan-feedback').classList.toggle('hidden', !plan);
    $('#plan-feedback').value = '';
    $('#approve-action').textContent = plan ? (state.language === 'en' ? 'Approve and implement' : 'Approuver et réaliser') : (state.language === 'en' ? 'Allow' : 'Autoriser');
    $('#deny-action').textContent = plan ? (state.language === 'en' ? 'Revise plan' : 'Réviser le plan') : (state.language === 'en' ? 'Deny' : 'Refuser');
    // Only offered when the core says this answer will be remembered.
    $('#approve-session-action').classList.toggle('hidden', !pendingApproval.sessionKey);
    $('#approve-session-action').textContent = state.language === 'en' ? 'Always allow for this session' : 'Toujours autoriser pour cette session';
    if (window.ZaalisInlineApproval) window.ZaalisInlineApproval.open(pendingApproval);
    else $('#approval-modal').classList.add('active');
    $('#approve-action').focus();
}

function requestApproval(description, content, options = {}) {
    return new Promise((resolve) => {
        approvalQueue.push({ ...options, description, content, resolve, plan: !!options.plan });
        showNextApproval();
    });
}

// `allow` is true, false, or 'session' for a yes that lasts until the session ends.
function answerApproval(allow) {
    const current = pendingApproval;
    pendingApproval = null;
    window.ZaalisInlineApproval?.close();
    $('#approval-modal').classList.remove('active');
    if (current) current.resolve(current.plan ? { allow, feedback: allow ? '' : $('#plan-feedback').value.trim() } : allow);
    // Agents working side by side may already have asked the same thing.
    if (current && allow === 'session') {
        for (let i = approvalQueue.length - 1; i >= 0; i--) {
            if (approvalQueue[i].sessionKey === current.sessionKey) approvalQueue.splice(i, 1)[0].resolve('session');
        }
    }
    showNextApproval();
}

$('#approve-action').addEventListener('click', () => answerApproval(true));
$('#approve-session-action').addEventListener('click', () => answerApproval('session'));
$('#deny-action').addEventListener('click', () => answerApproval(false));
$('#close-approval').addEventListener('click', () => answerApproval(false));

// ==========================================================
//  AI PANEL TABS
// ==========================================================
// ==========================================================
//  AI PANEL TABS
// ==========================================================
$$('.ai-tab').forEach(tab => {
    tab.addEventListener('click', () => {
        const isAgentsTab = tab.dataset.tab === 'agents';
        
        $$('.ai-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab.dataset.tab));
        $$('.ai-view').forEach(v => v.classList.toggle('active', v.id === 'view-' + tab.dataset.tab));
        if (typeof renderHistory === 'function') renderHistory(); // list follows the active tab

        // Re-evaluate the reasoning slider for the active context (chat model or lead agent)
        checkReasoningCompatibility();
        updateAttachAvailability();

        const lang = state.language || 'fr';
        // One line, on an empty conversation only: it used to pile up in the
        // history each time the tab was opened.
        const note = message => {
            const log = $('#agents-log');
            log.querySelectorAll('.agents-mode-note').forEach(item => item.remove());
            if (!message || log.querySelector('.msg-user, .msg-ai')) return;
            addMsg(log, 'system', null, message);
            log.lastElementChild?.classList.add('agents-mode-note');
        };
        if (isAgentsTab && !state.agentMode) {
            const count = activeTeamMembers().length;
            state.agentMode = count >= 2;
            note(state.agentMode ? (TRANSLATIONS[lang]['mode-agents-active'] || uiText('Mode Agents activé.')) + ' ' + count + ' ' + (TRANSLATIONS[lang]['active-agents'] || uiText('agents prêts.'))
                : TRANSLATIONS[lang]['min-agents-required']);
        } else if (!isAgentsTab && state.agentMode) {
            state.agentMode = false;
            note('');
            // The team goes on working while the other tab is shown.
            if (!agentTaskRunning) $$('.agent-card').forEach(c => {
                c.classList.remove('working');
                const badge = c.querySelector('.agent-badge');
                badge.textContent = TRANSLATIONS[lang]['status-idle'] || uiText('Inactif');
                badge.className = 'agent-badge idle';
            });
        }
    });
});

// ==========================================================
//  CLEAR TERMINAL
// ==========================================================
$('#clear-terminal').addEventListener('click', () => {
    if (chatAbort || agentTaskRunning) {
        toast(uiText('Arrêtez la tâche en cours avant d’effacer la conversation.'));
        return;
    }
    const lang = state.language || 'fr';
    $('#chat-messages').innerHTML = '';
    $('#agents-log').innerHTML = '';
    // Start fresh conversations so we don't overwrite saved ones.
    state.currentConvId = null;
    state.currentAgentConvId = null;
    state.chatHistory = [];
    resetContextMeasure();
    if (typeof updateTokenMeter === 'function') updateTokenMeter();
    addMsg($('#chat-messages'), 'system', null, TRANSLATIONS[lang]['terminal-cleared']);
    addMsg($('#agents-log'), 'system', null, TRANSLATIONS[lang]['history-cleared']);
    renderHistory();
});

// ==========================================================
//  MESSAGE HELPERS
// ==========================================================
function escapeHTML(str) {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

// Detect a file path on a code-fence info line (```js path=src/app.js).
// Mirrors the detection in extractFileBlocks so a collapsed card is shown for
// exactly the blocks that get written to disk. Returns the path or null.
function fenceFilePath(info) {
    info = (info || '').trim();
    if (!info) return null;
    // "run" / "read" blocks are commands / file requests, not files to write.
    if (/(^|\s)(run|read)(\s|$)/i.test(info)) return null;
    const pm = info.match(/(?:path|file|filename)\s*[:=]\s*["'`]?([^\s"'`]+)/i);
    if (pm) return pm[1].replace(/^\.?\//, '');
    // A bare token on the info line that looks like a path (slash or extension).
    for (const tok of info.split(/[\s:]+/).filter(Boolean)) {
        if (/[\/\\]/.test(tok) || /\.[A-Za-z0-9]+$/.test(tok)) return tok.replace(/^\.?\//, '');
    }
    return null;
}

// Wrap a written file's code in a collapsed, expandable card (one per file),
// so the chat stays readable and the user opens just the files they want.
function fileCard(path, innerHTML) {
    const icon = '<svg class="file-card-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
    const chevron = '<svg class="file-card-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    return `<details class="file-card"><summary>${icon}<span class="file-card-name">${escapeHTML(path)}</span>${chevron}</summary><div class="file-card-body">${innerHTML}</div></details>`;
}

// Minimal, safe Markdown -> HTML renderer (no dependency).
// Everything is HTML-escaped before any transform, so AI output cannot
// inject markup; only a known set of formatting tags is produced.
function renderMarkdown(src) {
    if (!src) return '';
    const NUL = '';

    // 1) Extract fenced code blocks so their content is left untouched.
    //    Capture the FULL info line (not just the language) so a file path on it
    //    (```js path=src/app.js) can be detected and rendered as a folded card.
    const codeBlocks = [];
    src = src.replace(/```([^\n]*)\r?\n([\s\S]*?)```/g, (m, info, code) => {
        const infoTrim = (info || '').trim();
        // An ```edit block renders as a red/green diff card, not raw markers.
        let editHunks = null, editPath = null;
        if (/(^|\s)edit(\s|$)/i.test(infoTrim.toLowerCase())) {
            const pm = infoTrim.match(/(?:path|file|filename)\s*[:=]\s*["'`]?([^\s"'`]+)/i);
            editPath = pm ? pm[1].replace(/^\.?\//, '') : (infoTrim.split(/[\s:]+/).find(t => t.toLowerCase() !== 'edit' && (/[\/\\]/.test(t) || /\.[A-Za-z0-9]+$/.test(t))) || null);
            if (editPath && typeof parseSearchReplace === 'function') editHunks = parseSearchReplace(code);
        }
        codeBlocks.push({ code: code.replace(/\n$/, ''), info: infoTrim, path: fenceFilePath(info), editPath, editHunks });
        return `${NUL}CODE${codeBlocks.length - 1}${NUL}`;
    });

    // 2) Escape the rest.
    let html = escapeHTML(src);

    // 3) Extract inline code (content already escaped).
    const inlineCode = [];
    html = html.replace(/`([^`\n]+)`/g, (m, c) => {
        inlineCode.push(c);
        return `${NUL}IC${inlineCode.length - 1}${NUL}`;
    });

    function inline(s) {
        s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
        s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
        s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
        s = s.replace(/!\[([^\]]*)\]\((data:image\/[a-zA-Z+.-]+;base64,[A-Za-z0-9+/=]+|https?:\/\/[^\s)]+)\)/g, 
            '<img src="$2" alt="$1" class="generated-image">');
        s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
            '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
        return s;
    }

    // 4) Block-level parsing, line by line.
    const lines = html.split('\n');
    const out = [];
    let listType = null;
    const closeList = () => { if (listType) { out.push(`</${listType}>`); listType = null; } };

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const line = lines[lineIndex];
        const table = window.ZaalisMarkdownTables?.tableAt(lines, lineIndex, inline);
        if (table) { closeList(); out.push(table.html); lineIndex = table.nextIndex - 1; continue; }
        if (new RegExp(`^${NUL}CODE\\d+${NUL}$`).test(line.trim())) { closeList(); out.push(line.trim()); continue; }
        let h = line.match(/^(#{1,6})\s+(.*)$/);
        if (h) { closeList(); const lvl = Math.min(h[1].length, 4); out.push(`<h${lvl}>${inline(h[2])}</h${lvl}>`); continue; }
        if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { closeList(); out.push('<hr>'); continue; }
        let bq = line.match(/^>\s?(.*)$/);
        if (bq) { closeList(); out.push(`<blockquote>${inline(bq[1])}</blockquote>`); continue; }
        let ul = line.match(/^\s*[-*+]\s+(.*)$/);
        if (ul) { if (listType !== 'ul') { closeList(); out.push('<ul>'); listType = 'ul'; } out.push(`<li>${inline(ul[1])}</li>`); continue; }
        let ol = line.match(/^\s*\d+\.\s+(.*)$/);
        if (ol) { if (listType !== 'ol') { closeList(); out.push('<ol>'); listType = 'ol'; } out.push(`<li>${inline(ol[1])}</li>`); continue; }
        if (/^\s*$/.test(line)) { closeList(); continue; }
        closeList();
        out.push(`<p>${inline(line)}</p>`);
    }
    closeList();
    html = out.join('\n');

    // 5) Restore code.
    html = html.replace(new RegExp(`${NUL}IC(\\d+)${NUL}`, 'g'), (m, i) => `<code>${inlineCode[+i]}</code>`);
    html = html.replace(new RegExp(`${NUL}CODE(\\d+)${NUL}`, 'g'), (m, i) => {
        const b = codeBlocks[+i];
        // Edit block -> diff card (red/green), so the user never sees raw markers.
        if (b.editPath && b.editHunks && b.editHunks.length) {
            return diffCardHTML(b.editPath, b.editHunks);
        }
        const language = (b.path ? b.path.split('.').pop() : b.info.split(/\s/)[0] || '').replace(/[^a-z0-9+#-]/gi, '').slice(0, 24);
        const highlighted = typeof highlightCode === 'function' && b.code.length <= 200000 ? highlightCode(b.code) : escapeHTML(b.code);
        const pre = uiTemplate(`<div class="code-snippet"><div class="code-snippet-bar"><span>${escapeHTML(language || 'code')}</span><button type="button" class="code-copy-btn" aria-label="Copier le code">Copier</button></div><pre class="code-block"><code>${highlighted}</code></pre></div>`);
        // Fold ONLY a real code file: it must name a file (path=) AND be more
        // than a couple of lines. A one/two-line snippet — or any block without
        // a path — stays inline, so only full files in the summary collapse.
        const lineCount = b.code.split('\n').length;
        return (b.path && lineCount > 2) ? fileCard(b.path, pre) : pre;
    });

    return html;
}

document.addEventListener('click', async event => {
    const button = event.target.closest?.('.code-copy-btn');
    if (!button) return;
    const code = button.closest('.code-snippet')?.querySelector('code')?.textContent || '';
    try {
        await navigator.clipboard.writeText(code);
        button.textContent = state.language === 'en' ? 'Copied' : 'Copié';
        setTimeout(() => { button.textContent = state.language === 'en' ? 'Copy' : 'Copier'; }, 1800);
    } catch { button.textContent = state.language === 'en' ? 'Copy failed' : 'Copie impossible'; }
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Reveal `text` word-by-word into `el` (live typing effect), then replace it
// with the final rendered HTML. Used for the chat reply and the lead synthesis.
async function streamInto(el, text, finalHTML, signal, scrollEl, onProgress) {
    const words = String(text).split(/(\s+)/);
    // Reveal several words at a time for long answers so it never feels sluggish.
    const chunk = words.length > 400 ? 4 : (words.length > 150 ? 2 : 1);
    let acc = '';
    el.classList.add('md');
    for (let i = 0; i < words.length; i += chunk) {
        if (signal && signal.aborted) { acc = text; break; }
        acc += words.slice(i, i + chunk).join('');
        el.innerHTML = renderMarkdown(acc);
        if (typeof onProgress === 'function') onProgress(acc, false);
        if (scrollEl) followScroll(scrollEl);
        await sleep(13);
    }
    el.innerHTML = finalHTML != null ? finalHTML : renderMarkdown(text);
    if (typeof onProgress === 'function') onProgress(String(text), true);
    if (scrollEl) followScroll(scrollEl);
}

// Single rounded frame holding a generated image (clicking opens the lightbox).
function imageBubble(url, alt) {
    const safeAlt = (alt || '').replace(/"/g, '&quot;');
    return `<div class="image-gen-container"><img src="${url}" alt="${safeAlt}" class="generated-image"></div>`;
}

// Full-screen image viewer: download (top-left), close (top-right), title (bottom-left).
function openImageLightbox(url, alt) {
    const modal = $('#image-lightbox');
    if (!modal) return;
    $('#lightbox-img').src = url;
    $('#lightbox-img').alt = alt || '';
    const cap = $('#lightbox-caption');
    cap.textContent = alt || '';
    cap.style.display = alt ? 'block' : 'none';
    const dl = $('#lightbox-download');
    dl.href = url;
    dl.download = (alt ? alt.replace(/[^\w\-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) : 'image') + '.png';
    modal.classList.add('active');
}
function closeImageLightbox() { const m = $('#image-lightbox'); if (m) m.classList.remove('active'); }
if ($('#lightbox-close')) $('#lightbox-close').addEventListener('click', closeImageLightbox);
if ($('#image-lightbox')) $('#image-lightbox').addEventListener('click', e => { if (e.target.id === 'image-lightbox') closeImageLightbox(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeImageLightbox(); });
// Click any generated image (chat or reloaded) to open the lightbox.
document.addEventListener('click', e => {
    const img = e.target.closest && e.target.closest('.generated-image');
    if (img) { e.preventDefault(); openImageLightbox(img.getAttribute('src'), img.getAttribute('alt') || ''); }
});
// Web links inside AI/system answers open in the integrated browser (globe
// panel), so /deep-search sources stay in the same browsing workspace. Outside
// the native app there is no integrated browser: the link opens normally.
// Errors the user sees are short and clear; the technical cause goes to the
// IDE error journal (server-data/logs/ide-errors.log).
const TOAST_ALERT = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>';
const TOAST_OK = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
function reportIdeError({ source = 'interface', code = 'ui_error', title, message, detail = '', context = null, silent = false }) {
    if (!silent) showToast(title || uiText('Action impossible'), message, { icon: TOAST_ALERT, duration: 7000 });
    fetch('/api/error-log', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source, code, message, detail: String(detail || ''), context }) }).catch(() => {});
}
window.ZaalisErrorLog = { report: reportIdeError };

const chatLinkAt = target => {
    const a = target && target.closest && target.closest('a[href^="http://"], a[href^="https://"]');
    return a && a.closest('#chat-messages, #agents-log') ? a : null;
};
async function openInIdeBrowser(href, { external = false } = {}) {
    let detail = '';
    try {
        const r = await fetch(`/api/browser-open?url=${encodeURIComponent(href)}${external ? '&external=1' : ''}`);
        if (r.ok) return;
        const data = await r.json().catch(() => ({}));
        detail = `HTTP ${r.status} ${data.error || data.message || ''}`.trim();
        // Outside the native app there is no integrated browser: a new tab is the expected fallback.
        if (r.status === 503 && !external) { window.open(href, '_blank', 'noopener,noreferrer'); return; }
    } catch (error) { detail = error && error.message || String(error); }
    reportIdeError({ source: 'browser', code: external ? 'external_open_failed' : 'link_open_failed',
        title: uiText('Lien non ouvert'),
        message: external ? uiText('Le navigateur externe n’a pas pu être lancé. Copiez le lien pour l’ouvrir vous-même.')
            : uiText('Le navigateur intégré n’a pas pu ouvrir cette page. Réessayez, ou copiez le lien avec un clic droit.'),
        detail, context: { host: (() => { try { return new URL(href).hostname; } catch { return ''; } })() } });
}
function copyWithSelection(value) {
    const area = Object.assign(document.createElement('textarea'), { value });
    area.setAttribute('readonly', ''); area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    const previous = document.activeElement;
    document.body.append(area); area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } finally { area.remove(); previous?.focus?.({ preventScroll: true }); }
    if (!ok) throw new Error('execCommand copy refused');
}
async function copyLink(href) {
    try {
        // The async API first; a shell that refuses it still allows a copy of a selection.
        try {
            if (!navigator.clipboard || !window.isSecureContext) throw new Error('clipboard API unavailable');
            await navigator.clipboard.writeText(href);
        } catch (apiError) {
            try { copyWithSelection(href); }
            catch (fallbackError) { throw new Error(`${apiError.message} / ${fallbackError.message}`); }
        }
        showToast(uiText('Lien copié'), href.length > 90 ? href.slice(0, 87) + '…' : href, { icon: TOAST_OK, duration: 2500 });
    } catch (error) {
        reportIdeError({ source: 'clipboard', code: 'copy_failed', title: uiText('Copie impossible'),
            message: uiText('Le presse-papiers a refusé la copie du lien. Réessayez après avoir cliqué dans la fenêtre.'), detail: error && error.message });
    }
}
document.addEventListener('click', e => {
    const a = chatLinkAt(e.target);
    if (!a || !a.href) return;
    e.preventDefault();
    openInIdeBrowser(a.href);
});
// Right-click on a link: open it here or outside, or copy it.
document.addEventListener('contextmenu', e => {
    const a = chatLinkAt(e.target);
    if (!a || !a.href || !window.ZaalisActionMenu) return;
    e.preventDefault();
    const href = a.href;
    window.ZaalisActionMenu.open(a, [
        { label: uiText('Ouvrir dans le navigateur intégré'), run: () => openInIdeBrowser(href) },
        { label: uiText('Ouvrir dans le navigateur externe'), run: () => openInIdeBrowser(href, { external: true }) },
        { label: uiText('Copier le lien'), run: () => copyLink(href) },
    ], { point: { x: e.clientX, y: e.clientY } });
});
// A site without a favicon keeps its row aligned, without a broken image.
document.addEventListener('error', e => {
    if (e.target && e.target.classList && e.target.classList.contains('tl-link-favicon')) e.target.classList.add('is-missing');
}, true);

function formatAIResponse(text) {
    if (isImageGenModel()) {
        const imgMatch = text.match(/!\[([^\]]*)\]\(([^)]+)\)/);
        if (imgMatch) return imageBubble(imgMatch[2], imgMatch[1] || '');
    }

    const thinkRegex = /<think>([\s\S]*?)<\/think>/i;
    const match = text.match(thinkRegex);
    if (match) {
        const thinkContent = match[1].trim();
        const mainContent = text.replace(thinkRegex, '').trim();
        return `
            <details class="thinking-details">
                <summary>Processus de reflexion</summary>
                <div class="thinking-content md">${renderMarkdown(thinkContent)}</div>
            </details>
            <div class="response-text md">${renderMarkdown(mainContent)}</div>
        `;
    }
    return `<div class="md">${renderMarkdown(text)}</div>`;
}

function isMaxReasoning() {
    const levels = reasoningLevels();
    return levels.length > 1 && Number(state.reasoningLevel) === Number(levels[levels.length - 1].value);
}

function addMsg(container, type, label, text, isHTML = false) {
    const div = document.createElement('div');
    div.className = 'msg msg-' + type;
    let html = '';
    if (label) html += `<span class="msg-label ${String(label).toLowerCase().replace(/[^a-z0-9_-]/g, '')}">${escapeHTML(label)}</span>`;
    html += '<div class="msg-body"></div>';
    div.innerHTML = html;
    const body = div.querySelector('.msg-body');
    if (type === 'ai' && isMaxReasoning()) {
        body.classList.add('max-reasoning-text');
    }
    if (isHTML) {
        body.innerHTML = text;
    } else {
        body.textContent = text;
    }
    container.appendChild(div);
    // A message the user just sent always snaps to the bottom and re-engages
    // following; everything else only follows if the user is already there.
    if (type === 'user') forceScrollBottom(container, false);
    else followScroll(container);
    return body;
}

function addTypingMsg(container, label) {
    const div = document.createElement('div');
    div.className = 'msg msg-ai';
    let html = '';
    if (label) html += `<span class="msg-label ${String(label).toLowerCase().replace(/[^a-z0-9_-]/g, '')}">${escapeHTML(label)}</span>`;
    html += '<div class="msg-body"></div>';
    div.innerHTML = html;
    const body = div.querySelector('.msg-body');
    startThinking(body);
    container.appendChild(div);
    followScroll(container);
    return body;
}

