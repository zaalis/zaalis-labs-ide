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

function answerApproval(allow) {
    const current = pendingApproval;
    pendingApproval = null;
    window.ZaalisInlineApproval?.close();
    $('#approval-modal').classList.remove('active');
    if (current) current.resolve(current.plan ? { allow, feedback: allow ? '' : $('#plan-feedback').value.trim() } : allow);
    showNextApproval();
}

$('#approve-action').addEventListener('click', () => answerApproval(true));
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
        if (isAgentsTab && !state.agentMode) {
            state.agentMode = true;

            const checked = $$('.agent-check:checked');
            if (checked.length < 2) {
                addMsg($('#agents-log'), 'system', null, TRANSLATIONS[lang]['min-agents-required']);
                state.agentMode = false;
            } else {
                addMsg($('#agents-log'), 'system', null, (TRANSLATIONS[lang]['mode-agents-active'] || uiText('Mode Agents activé.')) + ' ' + checked.length + ' ' + (TRANSLATIONS[lang]['active-agents'] || uiText('agents prêts.')));
            }
        } else if (!isAgentsTab && state.agentMode) {
            state.agentMode = false;
            addMsg($('#agents-log'), 'system', null, TRANSLATIONS[lang]['mode-agents-inactive'] || uiText('Mode Agents desactive.'));
            $$('.agent-card').forEach(c => {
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

// ==========================================================
//  CHAT - SINGLE AI
// ==========================================================
async function callAI(model, submodel, message, systemPrompt, images = [], signal = undefined, history = []) {
    const { keys, ...safeConfig } = state.config;
    const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model, submodel, message, systemPrompt,
            root: state.projectRoot,
            terminalSessionId: terminalSessionId || undefined,
            config: safeConfig,
            language: state.language || 'fr',
            reasoningLevel: state.reasoningLevel,
            images, history
        }),
        signal
    });
    try {
        return await res.json();
    } catch {
        return { error: `Reponse invalide du serveur (HTTP ${res.status} ${res.statusText})` };
    }
}

async function readAgentEventStream(res, onEvent) {
    const reader = res.body && res.body.getReader ? res.body.getReader() : null;
    if (!reader) {
        try { return await res.json(); }
        catch { return { error: `Reponse invalide du serveur (HTTP ${res.status} ${res.statusText})` }; }
    }
    const decoder = new TextDecoder();
    let buffer = '';
    let result = null;
    let streamError = null;
    let parseError = false;
    const handleLine = (line) => {
        const clean = line.trim();
        if (!clean) return;
        let event = null;
        try {
            event = JSON.parse(clean);
        } catch {
            parseError = true;
            return;
        }
        if (event.type === 'done') {
            result = event.result || {};
        } else if (event.type === 'error') {
            streamError = event.error || uiText('Erreur agent.');
        }
        if (typeof onEvent === 'function') onEvent(event);
    };
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) handleLine(line);
    }
    buffer += decoder.decode();
    if (buffer) handleLine(buffer);
    if (result) return result;
    if (streamError) return { error: streamError };
    if (parseError) return { error: `Flux agent invalide (HTTP ${res.status} ${res.statusText}).` };
    return { error: `Reponse agent incomplete (HTTP ${res.status} ${res.statusText}).` };
}

async function callAgentAI(model, submodel, message, images = [], signal = undefined, history = [], options = {}) {
    const { keys, ...safeConfig } = state.config;
    const wantsStream = typeof options.onEvent === 'function';
    const res = await fetch('/api/agent-chat', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(wantsStream ? { 'Accept': 'application/x-ndjson' } : {})
        },
        body: JSON.stringify({
            model,
            submodel,
            message,
            root: state.projectRoot,
            // Agents mode overrides these per agent: workers run read-only so
            // several of them can never fight over the same files.
            permissionMode: options.permissionMode || state.permissionMode,
            rolePrompt: options.rolePrompt || undefined,
            addDirs: Array.isArray(state.extraDirs) && state.extraDirs.length ? state.extraDirs : undefined,
            language: state.language || 'fr',
            config: safeConfig,
            reasoningLevel: state.reasoningLevel,
            images,
            history,
            conversationId: options.conversationId,
            sessionId: options.sessionId,
            computerControl: options.computerControl === undefined ? !!state.computerControl : !!options.computerControl,
            stream: wantsStream
        }),
        signal
    });
    if (wantsStream) return readAgentEventStream(res, (event) => {
        handleRustInteractiveEvent(event).catch((error) => {
            if (typeof showToast === 'function') showToast('Rust core', error.message || String(error), { icon: '!' });
        });
        options.onEvent(event);
    });
    try {
        return await res.json();
    } catch {
        return { error: `Reponse invalide du serveur (HTTP ${res.status} ${res.statusText})` };
    }
}

async function handleRustInteractiveEvent(event) {
    if (!event || !event.sessionId || !event.requestId) return;
    const lang = state.language || 'fr';
    let body = null;
    if (event.type === 'permission_required') {
        const detail = [event.target, ...(event.risks || [])].filter(Boolean).join('\n');
        const allow = await requestApproval(event.summary || (lang === 'en' ? 'Allow this action?' : 'Autoriser cette action ?'), detail, { host: event.approvalHost });
        body = { kind: 'permission', allow, scope: 'once' };
    } else if (event.type === 'plan_required') {
        const decision = await requestApproval(lang === 'en' ? 'Approve this implementation plan?' : "Approuver ce plan d'implémentation ?", event.content || '', { plan: true, host: event.approvalHost });
        body = { kind: 'plan', ...decision };
    } else if (event.type === 'clarification_required') {
        const answers = await window.ZaalisClarification.request(event.questions || []);
        body = { kind: 'clarification', answers };
    } else if (event.type === 'budget_required') {
        const allow = await requestApproval(lang === 'en' ? 'The agent budget is exhausted. Continue?' : "Le budget de l'agent est atteint. Continuer ?", event.limit || '', { host: event.approvalHost });
        body = { kind: 'budget', stop: !allow };
    }
    if (!body) return;
    const response = await fetch('/api/rust-core/decision', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, sessionId: event.sessionId, requestId: event.requestId })
    });
    if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || `Decision Rust HTTP ${response.status}`);
    }
}

// Token / context meter. It only ever shows what the provider reported for
// the most recent model call of this conversation; nothing is estimated.
function resetContextMeasure() {
    state.contextTokens = 0;
    state.contextMeasured = false;
}
function recordContextMeasure(tokens) {
    const value = Number(tokens);
    if (!Number.isFinite(value) || value <= 0) return;
    state.contextTokens = Math.round(value);
    state.contextMeasured = true;
    updateTokenMeter();
}
function updateTokenMeter() {
    const fill = $('#token-fill'), txt = $('#token-text');
    if (!fill || !txt) return;
    const win = contextWindow(modelSelect.value, submodelSelect.value);
    const measured = !!state.contextMeasured;
    const used = measured ? state.contextTokens || 0 : 0;
    const pct = measured ? Math.min(100, Math.round((used / win) * 100)) : 0;
    fill.style.width = pct + '%';
    fill.classList.toggle('warn', pct >= 70 && pct < 90);
    fill.classList.toggle('full', pct >= 90);
    txt.textContent = measured ? `${fmtTokens(used)} / ${fmtTokens(win)} (${pct}%)` : `— / ${fmtTokens(win)}`;
    const meter = $('#token-meter');
    if (meter) meter.dataset.measured = String(measured);
}

// Auto-compact the context when it nears the model's window (summarize old turns).
// Local models compact earlier (60 %) because they have smaller windows.
async function maybeCompact(model, submodel) {
    return compactContext(model, submodel, { force: false });
}

// Summarize older turns into a compact recap to free up context space.
// force = true runs it on demand (the /compact command), even below the threshold.
async function compactContext(model, submodel, opts = {}) {
    const force = !!opts.force;
    const win = contextWindow(model, submodel);
    const threshold = (model === 'local' || model === 'gguf') ? 0.60 : 0.75;
    const lang = state.language || 'fr';
    // Automatic compaction relies on the provider's exact measurement only.
    if (!force && (!state.contextMeasured || state.contextTokens < win * threshold)) return false;
    if (state.chatHistory.length <= 4) {
        if (force) addMsg($('#chat-messages'), 'system', null,
            lang === 'en' ? 'Nothing to compact yet — the conversation is too short.'
                          : 'Rien à compacter pour l’instant — la conversation est trop courte.');
        return false;
    }
    const keep = 4;
    const older = state.chatHistory.slice(0, state.chatHistory.length - keep);
    const recent = state.chatHistory.slice(state.chatHistory.length - keep);
    const text = older.map(h => `${h.role}: ${h.content}`).join('\n');
    addMsg($('#chat-messages'), 'system', null, lang === 'en' ? 'Compacting context…' : 'Compactage du contexte…');
    try {
        const prompt = (lang === 'en'
            ? 'Summarize the conversation below concisely, keeping every important fact, decision, file and context. Under 250 words:\n\n'
            : 'Resume la conversation ci-dessous de maniere concise, en gardant chaque fait, decision, fichier et contexte important. En moins de 250 mots :\n\n') + text;
        const data = await callAI(model, submodel, prompt, null, [], undefined, []);
        const summary = (data && data.response) || '';
        state.chatHistory = [{ role: 'user', content: (lang === 'en' ? '[Earlier context summary]: ' : '[Résumé du contexte précédent] : ') + summary }, ...recent];
        // The new size is unknown until the provider measures the next call.
        resetContextMeasure();
        updateTokenMeter();
        addMsg($('#chat-messages'), 'system', null,
            lang === 'en' ? 'Context compacted. Its exact size will be measured on the next reply.' : 'Contexte compacté. Sa taille exacte sera mesurée à la prochaine réponse.');
        saveConversation();
        return true;
    } catch {
        addMsg($('#chat-messages'), 'system', null,
            lang === 'en' ? 'Compaction failed.' : 'Échec du compactage.');
        return false;
    }
}

// Collapsible reasoning block (like Codex): "Réflexion durant Xs".
function reasoningBlock(thinking, durationMs) {
    const lang = state.language || 'fr';
    const label = (lang === 'en' ? 'Reasoned for ' : 'Réflexion durant ') + fmtDuration(durationMs);
    const chevron = '<svg class="reasoning-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    return `<details class="reasoning"><summary><span class="reasoning-spark"></span><span class="reasoning-label">${label}</span>${chevron}</summary><div class="reasoning-body md">${renderMarkdown(thinking)}</div></details>`;
}

// --- Send / Stop button state ---
let chatAbort = null;
const pendingChatQueue = new window.ZaalisPendingQueue('chat-input');
const pendingAgentQueue = new window.ZaalisPendingQueue('agents-input');
pendingChatQueue.onSend = () => { if (!chatAbort && pendingChatQueue.length) sendChat(pendingChatQueue.take()); };
pendingAgentQueue.onSend = () => { if (!agentTaskRunning && pendingAgentQueue.length) sendAgentTask(pendingAgentQueue.take()); };
let agentTaskRunning = false;
let agentAbort = null;
const SEND_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';
const STOP_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="none"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>';
function createQueuedDraft(message) {
    const consumed = consumeAttachments();
    return { message: String(message || '').trim(), ...consumed };
}
function createChatDraft(message) { return createQueuedDraft(message); }
function createAgentDraft(message) { return createQueuedDraft(message); }
function queuePendingChat(message) { pendingChatQueue.push(createChatDraft(message), state.currentConvId); return true; }
function queuePendingAgent(message) { pendingAgentQueue.push(createAgentDraft(message), state.currentAgentConvId); return true; }
function takePendingChatDraft() { return pendingChatQueue.take(); }
function takePendingAgentDraft() { return pendingAgentQueue.take(); }
function setChatBusy(on) {
    const btn = $('#send-btn');
    document.body.classList.toggle('ai-busy', !!on);
    if (typeof renderProjectPanelHistory === 'function') renderProjectPanelHistory(activeKind());
    else if (typeof renderSidebarConversations === 'function') renderSidebarConversations();
    if (!btn) return;
    btn.setAttribute('aria-label', on ? 'Arrêter la réponse' : 'Envoyer le message');
    btn.setAttribute('title', on ? 'Arrêter la réponse' : 'Envoyer le message');
    $('#chat-messages')?.setAttribute('aria-busy', String(!!on));
    btn.classList.toggle('stop', on);
    btn.innerHTML = on ? STOP_ICON : SEND_ICON;
}

async function sendChat(input) {
    const model = modelSelect.value;
    const submodel = submodelSelect.value;
    if (model === 'gguf' && !submodel) {
        showToast(state.language === 'en' ? 'No GGUF model' : 'Aucun modèle GGUF',
            state.language === 'en' ? 'Install a local model before starting this chat.' : 'Installez un modèle local avant de démarrer ce chat.', { icon: '!' });
        $('#gguf-install-shortcut')?.focus();
        return;
    }

    const lang = state.language || 'fr';
    const draft = (input && typeof input === 'object') ? input : createChatDraft(input);
    const message = draft.message || '';
    const { aiText = '', names = [], images = [] } = draft;

    const isLocal = model === 'local' || model === 'gguf';
    const modelLabel = providerShortLabel(modelSelect.options[modelSelect.selectedIndex]);
    let completed = false;
    let aborted = false;

    // Claim the turn before the first await: rapid submits must join the queue.
    const controller = new AbortController();
    chatAbort = controller;
    setChatBusy(true);
    try { await maybeCompact(model, submodel); }
    catch (error) { chatAbort = null; setChatBusy(false); toast(error.message); return; }
    if (controller.signal.aborted) { chatAbort = null; setChatBusy(false); return; }

    // Project tree goes into the SYSTEM prompt (background), on the first message
    // OR whenever the project changed since the last injection — so switching
    // project "à chaud" actually updates the assistant's context instead of
    // keeping the old tree. Weak models still don't get it on every turn.
    // Project context is injected by /api/agent-chat, shared with the CLI.
    if (state.projectRoot) state.lastContextRoot = state.projectRoot;
    let aiMessage = message + aiText;
    // /fast and /deep tweak the answer style without touching the tool protocol.
    if (state.responseStyle === 'fast') {
        aiMessage += lang === 'en'
            ? '\n\n[STYLE] Be concise: short, direct answers, minimal preamble.'
            : '\n\n[STYLE] Sois concis : réponses courtes et directes, peu de préambule.';
    } else if (state.responseStyle === 'deep') {
        aiMessage += lang === 'en'
            ? '\n\n[STYLE] Be thorough: consider edge cases, explain trade-offs, and verify with reads/searches when useful.'
            : '\n\n[STYLE] Sois approfondi : considère les cas limites, explique les compromis, et vérifie via lectures/recherches si utile.';
    }
    // user message stays clean
    const displayMsg = message + (names.length ? `\n📎 ${names.join(', ')}` : '');
    addMsg($('#chat-messages'), 'user', lang === 'en' ? 'You' : 'Vous', displayMsg);
    saveConversation('chat');
    const activeConversation = state.conversations.find(conv => conv.id === state.currentConvId);
    // One message holds the whole turn, in order: text, actions, file changes.
    const timeline = window.ZaalisTimeline.create($('#chat-messages'), {
        label: modelLabel, checkpoint: () => saveConversation('chat')
    });
    const body = timeline.body;
    if (isMaxReasoning()) body.classList.add('max-reasoning-text');

    // For local models, limit history to avoid overflowing the context window.
    // Keep only the last N turns so the system prompt + project context fit.
    let history = state.chatHistory.slice();
    if (isLocal) {
        const win = contextWindow(model, submodel);
        const sysTokens = 4096;
        const msgTokens = estimateTokens(aiMessage);
        const budget = Math.max(0, win - sysTokens - msgTokens - 2048); // reserve 2k for response
        let histTokens = 0;
        let cutIdx = history.length;
        for (let i = history.length - 1; i >= 0; i--) {
            histTokens += estimateTokens(history[i].content);
            if (histTokens > budget) { cutIdx = i + 1; break; }
        }
        if (cutIdx > 0 && cutIdx < history.length) {
            history = history.slice(cutIdx);
        }
    }

    try {
        const data = await callAgentAI(model, submodel, aiMessage, images, controller.signal, history, {
            conversationId: activeConversation?.id,
            sessionId: activeConversation?.sessionId,
            onEvent: (event) => {
                if (event && event.type === 'context_measured') recordContextMeasure(event.tokens);
                timeline.onEvent(event);
                window.ZaalisWorkspace?.onAgentEvent(event);
            }
        });
        if (data.usage) {
            recordContextMeasure(data.usage.context);
            state.lastTurnUsage = { input: data.usage.turnInput || 0, output: data.usage.turnOutput || 0, model: `${model} / ${submodel}` };
        }
        if (data.workspaceSelection) await applyWorkspaceSelection(data.workspaceSelection, activeConversation);
        if (data.error) {
            timeline.fail(data.error);
        } else {
            completed = true;
            const responseText = data.response || '';
            const formatted = formatAIResponse(responseText);
            const isImg = formatted.includes('generated-image');
            // A generated image is a single picture, not a working timeline.
            body.classList.toggle('has-image', isImg);
            if (isImg) {
                timeline.finish(data);
                body.innerHTML = formatted;
                body.dataset.markdownSource = responseText;
            } else {
                timeline.finish(data);
            }

            // Update conversation memory + token meter. For images, keep a light
            // placeholder in memory instead of the heavy base64 data URL.
            let assistantMemory = responseText;
            if (isImg) {
                const am = responseText.match(/!\[([^\]]*)\]/);
                assistantMemory = am && am[1] ? `[Image générée : ${am[1]}]` : '[Image générée]';
            }
            if (Array.isArray(data.toolResults) && data.toolResults.length) {
                const toolMemory = data.toolResults
                    .map(t => `[${t.tool || 'outil'}] ${t.summary || ''}\n${String(t.text || '').slice(0, 4000)}`)
                    .join('\n\n');
                assistantMemory += `\n\n[Outils utilises]\n${toolMemory}`;
            }
            if (Array.isArray(data.todos) && data.todos.length) {
                const todoMemory = data.todos
                    .map(t => `- [${t.status || 'pending'}] ${t.content || ''}`)
                    .join('\n');
                assistantMemory += `\n\n[TODO STATE]\n${todoMemory}`;
            }
            state.chatHistory.push({ role: 'user', content: aiMessage }, { role: 'assistant', content: assistantMemory });
        }
    } catch (err) {
        if (err && err.name === 'AbortError') {
            aborted = true;
            timeline.fail(lang === 'en' ? 'Stopped.' : 'Interrompu.');
            pendingChatQueue.render();
        } else {
            timeline.fail(TRANSLATIONS[lang]['err-conn'] || uiText('Erreur de connexion au serveur.'));
        }
    } finally {
        chatAbort = null;
        setChatBusy(false);
    }

    if (!completed) {
        const retry = document.createElement('button'); retry.type = 'button';
        retry.className = 'collab-retry'; retry.textContent = lang === 'en' ? 'Retry this request' : 'Réessayer cette demande';
        retry.addEventListener('click', () => { if (!chatAbort) { retry.remove(); sendChat(draft); } });
        body.append(retry);
    }
    saveConversation('chat', true);
    const measuredConversation = state.conversations.find(conv => conv.id === state.currentConvId);
    if (measuredConversation && state.contextMeasured && measuredConversation.contextTokens !== state.contextTokens) {
        measuredConversation.contextTokens = state.contextTokens;
        persistChats('chat');
    }
    if (completed && !aborted && pendingChatQueue.length) {
        const next = takePendingChatDraft();
        if (next) setTimeout(() => sendChat(next), 0);
    }
}

// Handle AI file modifications based on permission mode.
// Writes EVERY file block the model emits (creating files/folders as needed),
// not just the currently-open file — this is what makes it behave like a CLI/IDE.
// ==========================================================
//  DIFF-BASED FILE EDITS (Claude-Code-style Edit tool)
// ==========================================================
// Curly quotes -> straight, so a SEARCH typed with straight quotes still matches
// a file that uses typographic quotes (mirrors Claude Code's normalizeQuotes).
function normalizeQuotesEdit(s) {
    return String(s)
        .replace(/[‘’]/g, "'")
        .replace(/[“”]/g, '"');
}
// Strip trailing whitespace per line (Claude Code does this on new_string,
// except for markdown where two trailing spaces are a hard line break).
function stripTrailingWS(s) {
    return String(s).split('\n').map(l => l.replace(/[ \t]+$/, '')).join('\n');
}
function countOccurrences(hay, needle) {
    if (!needle) return 0;
    let n = 0, i = 0;
    while ((i = hay.indexOf(needle, i)) !== -1) { n++; i += needle.length; }
    return n;
}

// Apply one SEARCH/REPLACE hunk to `content`. Returns { ok, content, error }.
// Robustness ladder: exact match -> trailing-whitespace-insensitive -> quote
// normalized. Enforces uniqueness like Claude Code (ambiguous = error).
function applyOneHunk(content, search, replace, isMarkdown) {
    const newText = isMarkdown ? replace : stripTrailingWS(replace);

    // Insertion into empty file / append when SEARCH is empty.
    if (search === '') {
        return { ok: true, content: content ? content + '\n' + newText : newText };
    }

    // 1) exact
    let count = countOccurrences(content, search);
    if (count === 1) return { ok: true, content: content.replace(search, () => newText) };
    if (count > 1) return { ok: false, error: `le texte SEARCH apparaît ${count} fois (ajoute des lignes de contexte pour le rendre unique)` };

    // 2) trailing-whitespace-insensitive match (line by line)
    const looseSearch = stripTrailingWS(search);
    const looseContent = stripTrailingWS(content);
    count = countOccurrences(looseContent, looseSearch);
    if (count === 1) {
        // Find the matching span in the ORIGINAL content by walking lines.
        const idx = looseContent.indexOf(looseSearch);
        const before = looseContent.slice(0, idx);
        const startLine = before.split('\n').length - 1;
        const origLines = content.split('\n');
        const searchLineCount = looseSearch.split('\n').length;
        const actual = origLines.slice(startLine, startLine + searchLineCount).join('\n');
        if (countOccurrences(content, actual) === 1) {
            return { ok: true, content: content.replace(actual, () => newText) };
        }
    }

    // 3) quote-normalized match
    const nContent = normalizeQuotesEdit(content);
    const nSearch = normalizeQuotesEdit(search);
    count = countOccurrences(nContent, nSearch);
    if (count === 1) {
        const idx = nContent.indexOf(nSearch);
        const actual = content.substr(idx, search.length);
        if (countOccurrences(content, actual) === 1) {
            return { ok: true, content: content.replace(actual, () => newText) };
        }
    }
    if (count > 1) return { ok: false, error: `le texte SEARCH apparaît ${count} fois (rends-le unique)` };

    return { ok: false, error: uiText('le texte SEARCH est introuvable dans le fichier (copie-le EXACTEMENT, indentation comprise)') };
}

// Build a compact red/green diff (HTML) from a list of applied hunks.
function diffCardHTML(path, hunks) {
    const rows = [];
    for (const h of hunks) {
        (h.search ? h.search.split('\n') : []).forEach(l => rows.push(`<div class="diff-line del">- ${escapeHTML(l)}</div>`));
        (h.replace ? h.replace.split('\n') : []).forEach(l => rows.push(`<div class="diff-line add">+ ${escapeHTML(l)}</div>`));
        rows.push('<div class="diff-sep"></div>');
    }
    if (rows.length && rows[rows.length - 1] === '<div class="diff-sep"></div>') rows.pop();
    const icon = '<svg class="file-card-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
    const chevron = '<svg class="file-card-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    return `<details class="file-card diff-card"><summary>${icon}<span class="file-card-name">${escapeHTML(path)}</span><span class="diff-badge">diff</span>${chevron}</summary><div class="file-card-body diff-body">${rows.join('')}</div></details>`;
}

function commandCardHTML(cmd, output, opts = {}) {
    const lang = opts.lang || state.language || 'fr';
    const failed = !!opts.error;
    const duration = opts.duration != null ? ` · ${opts.duration}s` : '';
    const badge = failed ? (lang === 'en' ? 'error' : 'erreur') : `ok${duration}`;
    const title = lang === 'en' ? 'Command' : 'Commande';
    const empty = lang === 'en' ? '(no output)' : '(aucune sortie)';
    const text = `$ ${cmd}\n\n${failed ? opts.error : ((output || '').trim() || empty)}`;
    const icon = '<svg class="file-card-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>';
    const chevron = '<svg class="file-card-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    return `<details class="file-card tool-card command-card"><summary>${icon}<span class="file-card-name">${escapeHTML(title)}</span><span class="tool-badge">${escapeHTML(badge)}</span>${chevron}</summary><div class="file-card-body tool-card-body"><pre class="tool-pre">${escapeHTML(text)}</pre></div></details>`;
}

function agentToolCardHTML(result) {
    const lang = state.language || 'fr';
    const failed = !!(result && (result.error || result.blocked));
    const title = (result && (result.summary || result.tool)) || (lang === 'en' ? 'Tool' : 'Outil');
    const badge = failed ? (lang === 'en' ? 'blocked' : 'bloque') : 'ok';
    const text = (result && result.text) ? String(result.text) : (lang === 'en' ? '(no output)' : '(aucun resultat)');
    const icon = '<svg class="file-card-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82V9a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82z"/></svg>';
    const chevron = '<svg class="file-card-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    return `<details class="file-card tool-card command-card"><summary>${icon}<span class="file-card-name">${escapeHTML(title)}</span><span class="tool-badge">${escapeHTML(badge)}</span>${chevron}</summary><div class="file-card-body tool-card-body"><pre class="tool-pre">${escapeHTML(text)}</pre></div></details>`;
}

function pluralFr(n, one, many) { return n === 1 ? one : many; }
function toolDisplayName(result) {
    const tool = String(result && result.tool || '').toLowerCase();
    const input = result && result.input || {};
    if (tool === 'glob') return `glob ${input.pattern || ''}`.trim();
    if (tool === 'grep') return `grep ${input.pattern || ''}`.trim();
    if (tool === 'read') return `read ${(input.paths || []).join(', ')}`.trim();
    if (tool === 'task') return `sous-agent ${input.title || ''}`.trim();
    if (tool === 'todo') return 'todo';
    if (tool === 'run') return `run ${input.command || ''}`.trim();
    return result.summary || tool || 'outil';
}
function toolRunDetailsHTML(results) {
    if (!results.length) return '';
    const lang = state.language || 'fr';
    const count = results.length;
    const label = lang === 'en'
        ? `${count} ${count === 1 ? 'command executed' : 'commands executed'}`
        : `${count} ${pluralFr(count, 'commande executee', 'commandes executees')}`;
    const chevron = '<svg class="file-card-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    const body = results.map(r => {
        const failed = !!(r.error || r.blocked);
        const name = toolDisplayName(r);
        const badge = failed ? (lang === 'en' ? 'error' : 'erreur') : (r.tool || 'outil');
        const text = r.text ? String(r.text) : (lang === 'en' ? '(no output)' : '(aucun resultat)');
        return `<details class="ghost-tool-item${failed ? ' is-error' : ''}">
            <summary><span class="ghost-tool-name">${escapeHTML(name)}</span><span class="ghost-tool-badge">${escapeHTML(badge)}</span>${chevron}</summary>
            <pre class="ghost-tool-pre">${escapeHTML(text)}</pre>
        </details>`;
    }).join('');
    return `<details class="ghost-tool-group">
        <summary><span class="ghost-chevron">${chevron}</span><span>${escapeHTML(label)}</span></summary>
        <div class="ghost-tool-body">${body}</div>
    </details>`;
}
function fileChangeDetailsHTML(results) {
    const changes = [];
    for (const r of results) {
        const tool = String(r.tool || '').toLowerCase();
        const input = r.input || {};
        if (tool === 'edit' && input.path) {
            changes.push({
                kind: state.language === 'en' ? 'Modified' : 'Modifie',
                path: input.path,
                body: diffCardHTML(input.path, input.hunks || [])
            });
        } else if (tool === 'write' && input.path) {
            const content = String(input.content || '');
            changes.push({
                kind: state.language === 'en' ? 'Written' : 'Ecrit',
                path: input.path,
                body: `<pre class="ghost-tool-pre">${escapeHTML(content || '(vide)')}</pre>`
            });
        }
    }
    if (!changes.length) return '';
    const lang = state.language || 'fr';
    const label = lang === 'en'
        ? `${changes.length} ${changes.length === 1 ? 'file changed' : 'files changed'}`
        : `${changes.length === 1 ? 'Un fichier modifie' : changes.length + ' fichiers modifies'}`;
    const chevron = '<svg class="file-card-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    const body = changes.map(c => `<details class="ghost-tool-item ghost-file-change">
        <summary><span class="ghost-tool-name">${escapeHTML(c.kind)} ${escapeHTML(c.path)}</span>${chevron}</summary>
        <div class="ghost-tool-nested">${c.body}</div>
    </details>`).join('');
    return `<details class="ghost-tool-group ghost-change-group">
        <summary><span class="ghost-chevron">${chevron}</span><span>${escapeHTML(label)}</span></summary>
        <div class="ghost-tool-body">${body}</div>
    </details>`;
}
function agentToolResultsHTML(results) {
    const list = Array.isArray(results) ? results : [];
    const changes = list.filter(r => ['edit', 'write'].includes(String(r.tool || '').toLowerCase()));
    const reads = list.filter(r => !['edit', 'write'].includes(String(r.tool || '').toLowerCase()));
    return fileChangeDetailsHTML(changes) + toolRunDetailsHTML(reads);
}

// Apply every ```edit block. Returns { wroteAny, errors:[{path,error}] }.
async function applyEditBlocks(editBlocks, agentName, out, lang) {
    let wroteAny = false;
    const errors = [];
    const changed = [];
    for (const { path: targetFile, hunks } of editBlocks) {
        const isMarkdown = /\.(md|mdx)$/i.test(targetFile);
        // Load current content (from the open editor if available, else from disk).
        let current = null;
        if (state.openFiles[targetFile] && typeof state.openFiles[targetFile].content === 'string') {
            current = state.openFiles[targetFile].content;
        } else {
            try {
                const res = await fetch(`/api/file?root=${encodeURIComponent(state.projectRoot)}&path=${encodeURIComponent(targetFile)}`);
                const d = await res.json().catch(() => ({}));
                if (res.ok && !d.error) current = d.content || '';
            } catch {}
        }
        if (current === null) {
            errors.push({ path: targetFile, error: lang === 'en' ? 'file not found (use a write block to create it, or read it first)' : "fichier introuvable (utilise un bloc d'écriture pour le créer, ou lis-le d'abord)" });
            continue;
        }

        // Apply hunks sequentially; stop this file on first failure.
        let working = current;
        const applied = [];
        let failed = null;
        for (const h of hunks) {
            const r = applyOneHunk(working, h.search, h.replace, isMarkdown);
            if (!r.ok) { failed = r.error; break; }
            working = r.content;
            applied.push(h);
        }
        if (failed) {
            errors.push({ path: targetFile, error: failed });
            addMsg(out, 'system', null, `${lang === 'en' ? 'Edit failed' : 'Édition échouée'} — ${targetFile}: ${failed}`);
            continue;
        }
        if (working === current) {
            continue; // no-op edit
        }

        // Permission gate (same model as full-file writes).
        if (state.permissionMode === 'supervised') {
            const desc = lang === 'en' ? `${agentName} wants to edit ${targetFile}` : `${agentName} veut modifier ${targetFile}`;
            const preview = applied.map(h => `- ${(h.search || '').split('\n')[0]}\n+ ${(h.replace || '').split('\n')[0]}`).join('\n');
            const approved = await requestApproval(desc, preview.slice(0, 500));
            if (!approved) {
                addMsg(out, 'system', null, TRANSLATIONS[lang]['modification-refused'] || uiText('Modification refusee.'));
                continue;
            }
        }

        try {
            const res = await fetch('/api/file', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ root: state.projectRoot, path: targetFile, content: working })
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const result = await res.json();
            if (result.error) throw new Error(result.error);

            if (state.openFiles[targetFile]) {
                state.openFiles[targetFile].content = working;
                state.openFiles[targetFile].unsaved = false;
            }
            if (state.activeFile === targetFile) {
                textarea.value = working;
                updateGutter(working);
                if (typeof renderHighlight === 'function') renderHighlight();
                renderTabs();
            }
            changed.push({ tool: 'edit', input: { path: targetFile, hunks: applied } });
            wroteAny = true;
        } catch (err) {
            errors.push({ path: targetFile, error: err.message });
            addMsg(out, 'system', null, `${lang === 'en' ? 'Write error' : 'Erreur ecriture'} ${targetFile}: ${err.message}`);
        }
    }
    if (changed.length) addMsg(out, 'system', null, fileChangeDetailsHTML(changed), true);
    return { wroteAny, errors };
}

async function handleAIResponse(response, agentName, container) {
    const lang = state.language || 'fr';
    // Route system/terminal messages to the right view so Chat and Agents stay
    // completely separate (a refusal in Agents must not appear in the Chat).
    const out = $(container || '#chat-messages');

    if (!state.projectRoot) {
        addMsg(out, 'system', null,
            lang === 'en' ? 'Open a project folder first so changes can be written to disk.'
                          : 'Ouvrez d\'abord un dossier de projet pour pouvoir ecrire les modifications sur le disque.');
        return { editErrors: [] };
    }

    const editBlocks = extractEditBlocks(response);
    let blocks = extractFileBlocks(response);
    const commands = extractRunBlocks(response);

    // Fallback (legacy): prose names a file + a code block exists + a file is open.
    if (blocks.length === 0 && editBlocks.length === 0) {
        const fileMatch = response.match(/(?:fichier|file|ecrire dans|modifier|sauvegarder)\s+[`"]?([^\s`"]+\.\w+)[`"]?/i);
        const codeMatch = response.match(/```[^\n]*\n([\s\S]*?)```/);
        if (fileMatch && codeMatch && state.activeFile) {
            blocks = [{ path: state.activeFile, content: codeMatch[1].replace(/\n$/, '') }];
        }
    }

    if (blocks.length === 0 && editBlocks.length === 0 && commands.length === 0) return { editErrors: [] };

    // PLAN / READ-ONLY modes: the model may have proposed edits or commands, but
    // we never touch the disk or run anything. Tell the user what was skipped.
    if (isReadOnlyMode()) {
        const what = [];
        if (editBlocks.length || blocks.length) what.push(lang === 'en' ? 'file changes' : 'modifications de fichiers');
        if (commands.length) what.push(lang === 'en' ? 'commands' : 'commandes');
        const modeName = permissionLabel(state.permissionMode, lang);
        addMsg(out, 'system', null, lang === 'en'
            ? `${modeName} mode — ${what.join(' & ')} were NOT applied (read-only).`
            : `Mode ${modeName} — ${what.join(' et ')} non appliquées (lecture seule).`);
        return { editErrors: [] };
    }

    // Diff-based edits first (cheaper / preferred path).
    let editErrors = [];
    let wroteAny = false;
    if (editBlocks.length) {
        const er = await applyEditBlocks(editBlocks, agentName, out, lang);
        editErrors = er.errors;
        if (er.wroteAny) wroteAny = true;
    }
    const writeChanges = [];
    for (const { path: targetFile, content: codeContent } of blocks) {
        if (state.permissionMode === 'supervised') {
            const desc = lang === 'en'
                ? `${agentName} wants to write ${targetFile}`
                : `${agentName} veut ecrire ${targetFile}`;
            const approved = await requestApproval(
                desc,
                codeContent.substring(0, 500) + (codeContent.length > 500 ? '\n...' : '')
            );
            if (!approved) {
                addMsg(out, 'system', null, TRANSLATIONS[lang]['modification-refused'] || uiText('Modification refusee.'));
                continue;
            }
        }

        try {
            const res = await fetch('/api/file', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    root: state.projectRoot,
                    path: targetFile,
                    content: codeContent
                })
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const result = await res.json();
            if (result.error) throw new Error(result.error);

            if (state.openFiles[targetFile]) {
                state.openFiles[targetFile].content = codeContent;
                state.openFiles[targetFile].unsaved = false;
            }
            if (state.activeFile === targetFile) {
                textarea.value = codeContent;
                updateGutter(codeContent);
                if (typeof renderHighlight === 'function') renderHighlight();
                renderTabs();
            }

            writeChanges.push({ tool: 'write', input: { path: targetFile, content: codeContent } });
            wroteAny = true;
        } catch (err) {
            addMsg(out, 'system', null,
                `${lang === 'en' ? 'Write error' : 'Erreur ecriture'} ${targetFile}: ${err.message}`);
        }
    }
    if (writeChanges.length) addMsg(out, 'system', null, fileChangeDetailsHTML(writeChanges), true);

    // Refresh the file tree so newly-created files appear in the explorer.
    if (wroteAny) await loadFileTree();

    // Run terminal commands the AI requested (```run blocks).
    // Permission: supervised + semi ask first; auto runs without asking — EXCEPT
    // destructive commands, which always ask (unless mode is bypass).
    for (const cmd of commands) {
        const dangerous = isDangerousCommand(cmd);
        const needAsk = dangerous
            ? state.permissionMode !== 'bypass'
            : state.permissionMode !== 'auto' && state.permissionMode !== 'bypass';
        if (needAsk) {
            const desc = dangerous
                ? (lang === 'en' ? `${agentName} wants to run a DANGEROUS command` : `${agentName} veut exécuter une commande DANGEREUSE`)
                : (lang === 'en' ? `${agentName} wants to run a command` : `${agentName} veut exécuter une commande`);
            const approved = await requestApproval(desc, cmd);
            if (!approved) {
                addMsg(out, 'system', null,
                    lang === 'en' ? 'Command refused.' : 'Commande refusée.');
                continue;
            }
        }
        const t0 = Date.now();
        try {
            const res = await fetch('/api/exec', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ command: cmd, cwd: state.projectRoot })
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const execRes = await res.json();
            const duration = Math.round((Date.now() - t0) / 100) / 10;
            if (execRes.error) {
                addMsg(out, 'system', null, commandCardHTML(cmd, '', { lang, error: execRes.error, duration }), true);
            } else {
                const text = ((execRes.stdout || '') + (execRes.stderr ? '\n' + execRes.stderr : '')).trim();
                addMsg(out, 'system', null, commandCardHTML(cmd, text, { lang, duration }), true);
            }
        } catch (err) {
            const duration = Math.round((Date.now() - t0) / 100) / 10;
            addMsg(out, 'system', null, commandCardHTML(cmd, '', { lang, error: err.message, duration }), true);
        }
    }

    return { editErrors };
}

// When an ```edit block failed to apply (SEARCH not found / not unique), feed the
// exact errors back to the model so it can correct and retry — the agentic loop
// that makes editing feel like Claude Code. Bounded to avoid infinite retries.
async function resolveEditRetries(editErrors, model, submodel, isLocal, lang, depth = 0, opts = {}) {
    if (!editErrors || !editErrors.length || depth >= 2) return;
    if (!state.projectRoot) return;
    const out = $(opts.container || '#chat-messages');
    const retryHistory = Array.isArray(opts.history) ? opts.history : state.chatHistory.slice();
    const modelLabel = opts.modelLabel || (modelSelect.options[modelSelect.selectedIndex] ? providerShortLabel(modelSelect.options[modelSelect.selectedIndex]) : model);
    const persistToChat = opts.persistToChat !== false;

    // Re-send the files involved so the model can copy the exact text.
    let ctx = '';
    const seen = new Set();
    for (const e of editErrors) {
        if (seen.has(e.path)) continue;
        seen.add(e.path);
        try {
            const res = await fetch(`/api/file?root=${encodeURIComponent(state.projectRoot)}&path=${encodeURIComponent(e.path)}`);
            const d = await res.json().catch(() => ({}));
            const full = (res.ok && !d.error) ? (d.content || '') : '';
            const max = isLocal ? 4000 : 12000;
            ctx += `\n# ${e.path} (${lang === 'en' ? 'error' : 'erreur'}: ${e.error})\n\`\`\`\n${full.slice(0, max)}${full.length > max ? uiText('\n... (tronqué)') : ''}\n\`\`\`\n`;
        } catch {}
    }

    const followUp = (lang === 'en'
        ? 'Some edits did not apply. Here is the CURRENT content of each file — copy the SEARCH text EXACTLY from it (indentation included) and resend corrected ```edit blocks. Do not rewrite the whole file.\n'
        : "Certaines éditions n'ont pas pu être appliquées. Voici le contenu ACTUEL de chaque fichier — copie le texte SEARCH EXACTEMENT depuis celui-ci (indentation comprise) et renvoie des blocs ```edit corrigés. Ne réécris pas tout le fichier.\n") + ctx;

    addMsg(out, 'system', null, (lang === 'en' ? 'Retrying edits…' : 'Nouvelle tentative d\'édition…'));
    const sys = codeAgentPrompt(isLocal, modelIdentity(model, submodel, lang));
    const body = addTypingMsg(out, modelLabel);
    const controller = new AbortController();
    chatAbort = controller;
    setChatBusy(true);
    try {
        const data = await callAI(model, submodel, followUp, sys, [], controller.signal, retryHistory);
        stopThinking(body);
        if (data.error) { body.textContent = data.error; body.classList.add('error'); return; }
        const formatted = formatAIResponse(data.response);
        body.innerHTML = '<div class="stream-target"></div>';
        await streamInto(body.querySelector('.stream-target'), data.response, formatted, controller.signal, out);
        if (persistToChat) state.chatHistory.push(
            { role: 'user', content: `[${lang === 'en' ? 'Edit retry' : 'Réessai édition'}]` },
            { role: 'assistant', content: data.response }
        );
        const applied = await handleAIResponse(data.response, modelLabel, opts.container);
        if (applied && applied.editErrors && applied.editErrors.length) {
            await resolveEditRetries(applied.editErrors, model, submodel, isLocal, lang, depth + 1, opts);
        }
        if (opts.saveKind) saveConversation(opts.saveKind);
    } catch (err) {
        stopThinking(body);
        if (!(err && err.name === 'AbortError')) { body.textContent = TRANSLATIONS[lang]['err-conn'] || uiText('Erreur agent.'); body.classList.add('error'); }
    } finally {
        chatAbort = null;
        setChatBusy(false);
    }
}

// If the assistant asked to read project files (```read blocks), fetch their
// contents and feed them back so it can analyze them — then let it answer.
// Bounded: max files, max chars per file, and max read rounds (anti-loop).
async function resolveReadRequests(response, model, submodel, isLocal, lang, depth = 0) {
    if (depth >= 3) return;                 // hard cap on read rounds
    if (!state.projectRoot) return;
    const requested = extractReadBlocks(response);
    if (!requested.length) return;

    const maxFiles = isLocal ? 5 : 10;
    const maxChars = isLocal ? 4000 : 12000;
    const picked = requested.slice(0, maxFiles);
    const out = $('#chat-messages');

    let ctx = lang === 'en' ? 'Contents of the requested files:\n' : 'Contenu des fichiers demandés :\n';
    for (const p of picked) {
        try {
            const res = await fetch(`/api/file?root=${encodeURIComponent(state.projectRoot)}&path=${encodeURIComponent(p)}`);
            const d = await res.json().catch(() => ({}));
            if (!res.ok || d.error) { ctx += `\n# ${p}\n(${(d && d.error) || ('HTTP ' + res.status)})\n`; continue; }
            const full = d.content || '';
            ctx += `\n# ${p}\n\`\`\`\n${full.slice(0, maxChars)}${full.length > maxChars ? uiText('\n... (tronqué)') : ''}\n\`\`\`\n`;
        } catch { ctx += `\n# ${p}\n(${lang === 'en' ? 'read failed' : 'lecture impossible'})\n`; }
    }

    addMsg(out, 'system', null, (lang === 'en' ? 'Read: ' : 'Lecture : ') + picked.join(', '));

    // Re-query the model with the file contents so it produces the analysis.
    const sys = codeAgentPrompt(isLocal, modelIdentity(model, submodel, lang));
    const followUp = (lang === 'en'
        ? 'Here is the content you requested. Analyze it and answer the user now (do not request these same files again).\n\n'
        : 'Voici le contenu que tu as demandé. Analyse-le et réponds maintenant à l\'utilisateur (ne redemande pas ces mêmes fichiers).\n\n') + ctx;

    const modelLabel = providerShortLabel(modelSelect.options[modelSelect.selectedIndex]);
    const body = addTypingMsg(out, modelLabel);
    const controller = new AbortController();
    chatAbort = controller;
    setChatBusy(true);
    try {
        const data = await callAI(model, submodel, followUp, sys, [], controller.signal, state.chatHistory.slice());
        stopThinking(body);
        if (data.error) { body.textContent = data.error; body.classList.add('error'); return; }
        const reasoning = data.thinking ? reasoningBlock(data.thinking, 0) : '';
        const formatted = formatAIResponse(data.response);
        body.innerHTML = reasoning + '<div class="stream-target"></div>';
        await streamInto(body.querySelector('.stream-target'), data.response, formatted, controller.signal, out);
        // Keep conversation memory lean: record that files were read, not the dump.
        state.chatHistory.push(
            { role: 'user', content: `[${lang === 'en' ? 'Read files' : 'Lecture fichiers'}: ${picked.join(', ')}]` },
            { role: 'assistant', content: data.response }
        );
        updateTokenMeter();
        const applied = await handleAIResponse(data.response, modelLabel);
        if (applied && applied.editErrors && applied.editErrors.length) {
            await resolveEditRetries(applied.editErrors, model, submodel, isLocal, lang);
        }
        await resolveReadRequests(data.response, model, submodel, isLocal, lang, depth + 1);
    } catch (err) {
        stopThinking(body);
        if (!(err && err.name === 'AbortError')) { body.textContent = TRANSLATIONS[lang]['err-conn'] || uiText('Erreur agent.'); body.classList.add('error'); }
    } finally {
        chatAbort = null;
        setChatBusy(false);
        saveConversation();
    }
}

// Auto-grow a textarea downward as the user types (up to its CSS max-height).
function autoGrow(el) {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 120) + 'px';
}
function resetInput(el) { if (el) { el.value = ''; el.style.height = 'auto'; } }
['#chat-input', '#agents-input'].forEach(sel => {
    const t = $(sel);
    if (t) t.addEventListener('input', () => autoGrow(t));
});

// ---- Slash commands — central registry + handlers live in commands.js
// (SLASH_COMMANDS and runSlashCommand are defined there). This block only owns
// the Anthropic-style suggestion menu / input wiring.
const slashInput = $('#chat-input');
const slashMenu = document.createElement('div');
slashMenu.className = 'slash-menu';
slashMenu.id = 'slash-menu';
slashInput.closest('.chat-input-area').appendChild(slashMenu);
let slashItems = [], slashIndex = 0;
const slashOpen = () => slashMenu.classList.contains('open');

function renderSlash() {
    const lang = state.language || 'fr';
    slashMenu.innerHTML = '';
    slashItems.forEach((c, i) => {
        const item = document.createElement('div');
        item.className = 'slash-item' + (i === slashIndex ? ' active' : '');
        item.innerHTML = `<span class="slash-name">/${c.name}</span><span class="slash-desc">${lang === 'en' ? c.en : c.fr}</span>`;
        item.addEventListener('mousedown', e => { e.preventDefault(); slashIndex = i; acceptSlash(); });
        slashMenu.appendChild(item);
    });
}
function openSlash(prefix) {
    slashItems = SLASH_COMMANDS.filter(c => c.name.startsWith(prefix));
    if (!slashItems.length) { closeSlash(); return; }
    slashIndex = 0;
    renderSlash();
    slashMenu.classList.add('open');
}
function closeSlash() { slashMenu.classList.remove('open'); slashItems = []; }
function moveSlash(d) { slashIndex = (slashIndex + d + slashItems.length) % slashItems.length; renderSlash(); }
function acceptSlash() {
    const cmd = slashItems[slashIndex];
    closeSlash();
    if (!cmd) { resetInput(slashInput); return; }
    // Commands that take arguments: prefill "/name " and keep editing instead of
    // running immediately, so the user can type the pattern/path/etc.
    if (cmd.args) {
        slashInput.value = '/' + cmd.name + ' ';
        autoGrow(slashInput);
        slashInput.focus();
        return;
    }
    resetInput(slashInput);
    runSlashCommand(cmd.name, '');
}

// Decide whether a typed line is a command or a normal message.
function handleChatSubmit() {
    let text = slashInput.value.trim();
    if (!text) return;
    closeSlash();
    // Raccourcis façon Claude Code : `!commande` = /run, `# note` = /remember.
    if (text.startsWith('!') && text.length > 1) text = '/run ' + text.slice(1).trim();
    else if (/^#\s+\S/.test(text)) text = '/remember ' + text.replace(/^#\s+/, '');
    if (text.startsWith('/')) {
        if (chatAbort) {
            const lang = state.language || 'fr';
            showToast(lang === 'en' ? 'Command paused' : 'Commande en pause',
                lang === 'en' ? 'Wait for the current answer before running a slash command.' : 'Attends la fin de la reponse en cours pour lancer une commande slash.',
                { icon: '!', duration: 2400 });
            return;
        }
        const parts = text.slice(1).split(/\s+/);
        const name = parts[0].toLowerCase();
        const argStr = text.slice(1 + parts[0].length).trim();
        resetInput(slashInput);
        runSlashCommand(name, argStr);
        return;
    }
    if (chatAbort) {
        if (queuePendingChat(text)) resetInput(slashInput);
        return;
    }
    sendChat(createChatDraft(text));
    resetInput(slashInput);
}

// Show/hide the menu as the user types a "/command" (no space yet).
slashInput.addEventListener('input', () => {
    const v = slashInput.value;
    if (/^\/[\w.:-]*$/.test(v)) openSlash(v.slice(1).toLowerCase());
    else closeSlash();
});
// Capture phase so menu navigation wins over the Enter-to-send handler below.
slashInput.addEventListener('keydown', e => {
    if (!slashOpen()) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); e.stopImmediatePropagation(); moveSlash(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); e.stopImmediatePropagation(); moveSlash(-1); }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopImmediatePropagation(); acceptSlash(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeSlash(); }
}, true);
document.addEventListener('click', e => { if (!slashMenu.contains(e.target) && e.target !== slashInput) closeSlash(); });

// Chat input — Enter sends, Shift+Enter inserts a new line.
$('#chat-input').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleChatSubmit();
    }
});
$('#send-btn').addEventListener('click', () => {
    // While the AI is generating, the button is a "stop" circle -> cancel.
    if (chatAbort) { chatAbort.abort(); return; }
    handleChatSubmit();
});

// ==========================================================
//  AGENTS MODE - MULTI AI
// ==========================================================
// The checked, visible members of the team, in list order. Each one keeps its
// own card so that duplicates of a provider stay distinct.
function activeTeamMembers() {
    const members = [];
    $$('.agent-check:checked').forEach(cb => {
        const card = cb.closest('.agent-card');
        if (!card || card.dataset.removed === '1') return;
        const agent = card.dataset.agent;
        const roleSel = card.querySelector('.agent-role-select');
        const modelSel = card.querySelector('.agent-model-select');
        members.push({ agent, role: roleSel ? roleSel.value : 'developer', submodel: modelSel ? modelSel.value : state.config.ollamaModel, card });
    });
    return members;
}

function teamMemberName(labels, agent) {
    return typeof labels.__member === 'function' ? labels.__member(agent) : (labels[agent.agent] || agent.agent);
}

function buildRustAgentTeam(activeAgents, labels, lang) {
    const lead = activeAgents.find(agent => agent.role === 'lead') || activeAgents[0];
    const workers = activeAgents.filter(agent => agent !== lead);
    return [
        ...workers.map((agent, index) => ({
            role: {
                name: `worker_${index}_${agent.agent}`,
                label: `${teamMemberName(labels, agent)} · ${TRANSLATIONS[lang]['role-' + agent.role] || agent.role}`,
                instructions: `${ROLE_PROMPTS[agent.role]}\n${AGENT_COLLABORATION_PROMPT}\n${modelIdentity(agent.agent, agent.submodel, lang)}`,
                mutating: false
            },
            model: { provider: agent.agent, model: agent.submodel, reasoning: state.reasoningLevel },
            permissions: { mode: 'read-only' },
            depends_on: [], may_spawn: false
        })),
        {
            role: {
                name: 'lead',
                label: `${teamMemberName(labels, lead)} · ${TRANSLATIONS[lang]['role-' + lead.role] || lead.role}`,
                instructions: `${ROLE_PROMPTS[lead.role]}\n${AGENT_COLLABORATION_PROMPT}\n${modelIdentity(lead.agent, lead.submodel, lang)}\nSynthétise les contributions de tes dépendances et livre le résultat final.`,
                mutating: true
            },
            model: { provider: lead.agent, model: lead.submodel, reasoning: state.reasoningLevel },
            permissions: { mode: state.permissionMode },
            depends_on: workers.map((agent, index) => `worker_${index}_${agent.agent}`), may_spawn: true
        }
    ];
}

async function sendRustAgentTeam(task, taskDraft, activeAgents, labels) {
    if (state.config.rustAgentCore === false) return false;
    const lang = state.language || 'fr';
    const lead = activeAgents.find(agent => agent.role === 'lead') || activeAgents[0];
    const team = buildRustAgentTeam(activeAgents, labels, lang);
    const { aiText = '', names = [], images = [] } = taskDraft;
    if (!state.currentAgentConvId) state.currentAgentConvId = crypto.randomUUID();
    const response = await fetch('/api/rust-agent-team', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/x-ndjson' },
        signal: agentAbort?.signal,
        body: JSON.stringify({
            team, message: task + aiText, root: state.projectRoot,
            permissionMode: state.permissionMode, language: lang,
            reasoningLevel: state.reasoningLevel, images, stream: true,
            conversationId: state.currentAgentConvId,
            sessionId: state.agentConversations.find(conv => conv.id === state.currentAgentConvId)?.sessionId
        })
    });
    if (response.status === 404 || response.status === 503) return false;

    addMsg($('#agents-log'), 'user', lang === 'en' ? 'You' : 'Vous', task + (names.length ? `\n📎 ${names.join(', ')}` : ''));
    saveConversation('agents');
    const workers = activeAgents.filter(agent => agent !== lead);
    const timeline = window.ZaalisTimeline.create($('#agents-log'), {
        label: teamMemberName(labels, lead), checkpoint: () => saveConversation('agents')
    });
    const byId = new Map();
    let interrupted = false;
    const data = await readAgentEventStream(response, (event) => {
        handleRustInteractiveEvent(event).catch((err) => { console.error('[Swarm/Team interactive event]', err); });
        timeline.onEvent(event);
        window.ZaalisWorkspace?.onAgentEvent(event);
        if (event.type === 'rust_event' && event.event) {
            const frame = event.event;
            if (frame.type === 'agent_spawned' && frame.agent) {
                byId.set(frame.agent.id, frame.agent.role && frame.agent.role.name);
            }
            if (frame.type === 'agent_state_changed') {
                const currentState = frame.state?.state || frame.state;
                if (['failed', 'cancelled'].includes(currentState)) interrupted = true;
                const roleName = byId.get(frame.agent_id);
                const selected = roleName === 'lead' ? lead : workers.find((agent, index) => roleName === `worker_${index}_${agent.agent}`);
                const card = selected && selected.card;
                if (card) {
                    const badge = card.querySelector('.agent-badge');
                    const stateName = frame.state && frame.state.state || 'running';
                    card.classList.toggle('working', stateName === 'running');
                    if (badge) { badge.textContent = stateName; badge.className = `agent-badge ${stateName === 'done' ? 'done' : 'working'}`; }
                }
            }
        }
    }).catch(error => ({ error: error.name === 'AbortError' ? uiText('Interrompu.') : error.message }));
    if (data.error) timeline.fail(data.error);
    else timeline.finish(data);
    followScroll($('#agents-log'));
    saveConversation('agents', true);
    if (data.workspaceSelection) await applyWorkspaceSelection(data.workspaceSelection, state.agentConversations.find(conv => conv.id === state.currentAgentConvId));
    return { completed: !data.error && !interrupted };
}

// A read-only worker may be retried: a dropped connection, a rate limit or a
// provider overload should not silence a member of the team for the whole task.
async function callWorkerWithRetry(agent, submodel, message, images, signal, options, onRetry) {
    const transient = text => /(429|5\d\d|timeout|timed out|overload|rate.?limit|temporar|ECONN|ETIMEDOUT|fetch failed|connexion|surcharg)/i.test(String(text || ''));
    let last = { error: 'unknown' };
    for (let attempt = 0; attempt < 3; attempt++) {
        if (signal && signal.aborted) throw new DOMException('Stopped', 'AbortError');
        try {
            const data = await callAgentAI(agent, submodel, message, images, signal, [], options);
            if (!data.error || !transient(data.error)) return data;
            last = data;
        } catch (error) {
            if (error && error.name === 'AbortError') throw error;
            last = { error: error && error.message || String(error) };
        }
        if (attempt < 2) {
            if (onRetry) onRetry(attempt + 1);
            await new Promise(resolve => setTimeout(resolve, 1500 * (attempt + 1)));
        }
    }
    return last;
}

async function sendAgentTask(input) {
    const lang = state.language || 'fr';
    let task = (input && typeof input === 'object') ? String(input.message || '').trim() : String(input || '').trim();
    if (!state.agentMode) {
        addMsg($('#agents-log'), 'system', null, lang === 'en' ? "Activate Agent Mode first." : "Activez le Mode Agents d'abord.");
        return;
    }

    const labels = { codex: 'Codex', claude: 'Claude', gemini: 'Gemini', grok: 'Grok', mistral: 'Mistral', kimi: 'Kimi', local: 'Ollama', gguf: 'GGUF' };
    for (const provider of window.compatProviders || []) labels[`compat:${provider.id}`] = provider.label;
    // A member is its card: several members may share one provider (two
    // Claude with different models), so never look a card up by provider.
    const activeAgents = activeTeamMembers();
    labels.__member = member => {
        const base = labels[member.agent] || member.agent;
        if (activeAgents.filter(other => other.agent === member.agent).length < 2) return base;
        const model = typeof submodelLabelFor === 'function' ? submodelLabelFor(member.agent, member.submodel) : '';
        return `${base} (${model || member.submodel})`;
    };

    const missingModels = activeAgents.filter(a => !a.submodel);
    if (missingModels.length) {
        addMsg($('#agents-log'), 'system', null,
            lang === 'en'
                ? `${missingModels.map(a => labels[a.agent] || a.agent).join(', ')} has no installed model selected.`
                : `${missingModels.map(a => labels[a.agent] || a.agent).join(', ')} n'a aucun modele installe selectionne.`);
        return;
    }

    if (activeAgents.length < 2) {
        addMsg($('#agents-log'), 'system', null, TRANSLATIONS[lang]['min-agents-required'] || 'Minimum 2 agents requis.');
        return;
    }

    agentTaskRunning = true;
    agentAbort = new AbortController();
    let queueMayContinue = false;
    const sendButton = $('#agents-send-btn');
    sendButton.innerHTML = STOP_ICON; sendButton.classList.add('stop');
    sendButton.setAttribute('aria-label', 'Arrêter la tâche');
    $('#agents-log').setAttribute('aria-busy', 'true');
    try {

    const rustDraft = (input && typeof input === 'object') ? input : createAgentDraft(task);
    const rustRun = await sendRustAgentTeam(task, rustDraft, activeAgents, labels);
    if (rustRun) { queueMayContinue = rustRun.completed; return; }

    // Identify lead agent
    const leadIdx = activeAgents.findIndex(a => a.role === 'lead');
    let leadAgent;
    let workers = [];

    if (leadIdx !== -1) {
        leadAgent = activeAgents[leadIdx];
        workers = activeAgents.filter((_, idx) => idx !== leadIdx);
    } else {
        leadAgent = activeAgents[0];
        workers = activeAgents.slice(1);
        const noLeadMsg = lang === 'en'
            ? `No Project Lead selected. ${labels[leadAgent.agent]} will coordinate the response.`
            : `Aucun Chef de projet selectionne. ${labels[leadAgent.agent]} coordonnera la reponse.`;
        addMsg($('#agents-log'), 'system', null, noLeadMsg);
    }

    // Attach any selected files/images to the task given to the agents.
    const taskDraft = (input && typeof input === 'object') ? input : createAgentDraft(task);
    const { aiText = '', names = [], images: taskImages = [] } = taskDraft;
    const displayTask = task + (names.length ? `\n📎 ${names.join(', ')}` : '');
    task = task + aiText;
    // No static project tree here any more: every agent now runs on the engine,
    // which injects the project context itself and lets the agent read the real
    // files with glob/grep/read instead of working from a frozen listing.
    addMsg($('#agents-log'), 'user', lang === 'en' ? 'You' : 'Vous', displayTask);

    const agentsLog = $('#agents-log');

    // Thinking indicator = ONE standalone rectangle (no chat bubble around it),
    // with the wavy-dot animation. It shows only each agent's status
    // (analysing → done), never their full text — the lead does the summary.
    const teamBox = document.createElement('div');
    teamBox.className = 'msg msg-ai';
    teamBox.innerHTML = `
        <div class="team-thinking">
            <canvas class="wave-canvas"></canvas>
            <div class="team-thinking-body">
                <div class="team-thinking-head">
                    <span class="team-thinking-spark"></span>
                    <span>${TRANSLATIONS[lang]['team-thinking-title']}</span>
                    <span class="team-progress">0/${workers.length}</span>
                </div>
                <div class="team-thinking-list"></div>
            </div>
        </div>`;
    agentsLog.appendChild(teamBox);
    followScroll(agentsLog);
    const teamList = teamBox.querySelector('.team-thinking-list');
    const teamProgress = teamBox.querySelector('.team-progress');
    const waveCanvas = teamBox.querySelector('.wave-canvas');
    startWave(waveCanvas);

    let context = '';
    let completedCount = 0;

    // Run worker agents sequentially — each only contributes to the shared context.
    for (const member of workers) {
        const { agent, role, submodel, card } = member;
        if (agentAbort.signal.aborted) throw new DOMException('Stopped', 'AbortError');
        card.classList.add('working');
        const badge = card.querySelector('.agent-badge');
        badge.textContent = TRANSLATIONS[lang]['status-working'];
        badge.className = 'agent-badge working';

        const roleLabel = TRANSLATIONS[lang]['role-' + role] || role;
        const line = document.createElement('div');
        line.className = 'team-agent-line';
        line.innerHTML = `<span class="team-agent-name">${teamMemberName(labels, member)} · ${roleLabel}</span><span class="team-agent-status">${lang === 'en' ? 'analysing…' : 'analyse en cours…'}</span>`;
        teamList.appendChild(line);
        followScroll(agentsLog);
        const statusText = line.querySelector('.team-agent-status');

        // Same engine as Chat and the CLI: the role is layered on top of the
        // engine prompt, so a worker keeps read/glob/grep to inspect the real
        // project instead of guessing from a static tree.  read-only means it
        // can never write, which is what kept several agents safe until now.
        const workerRolePrompt = `${ROLE_PROMPTS[role]}\n${AGENT_COLLABORATION_PROMPT}\n${modelIdentity(agent, submodel, lang)}`;
        const fullMessage = context
            ? (lang === 'en'
                ? `[Previous agents context]:\n${context}\n\n[User task]: ${task}`
                : `[Contexte des agents precedents]:\n${context}\n\n[Tache utilisateur]: ${task}`)
            : task;

        try {
            // Workers are read-only, so a transient failure can safely be retried.
            const data = await callWorkerWithRetry(agent, submodel, fullMessage, taskImages, agentAbort.signal, {
                rolePrompt: workerRolePrompt,
                permissionMode: 'read-only',
                computerControl: false
            }, retry => { statusText.textContent = lang === 'en' ? `retrying (${retry})…` : `nouvel essai (${retry})…`; });
            if (data.error) {
                statusText.textContent = lang === 'en' ? 'error' : 'erreur';
                statusText.classList.add('err');
                // The lead must know a colleague is missing, not assume they had nothing to say.
                context += `\n[${teamMemberName(labels, member)} (${roleLabel})]: ${lang === 'en' ? 'UNAVAILABLE — this member failed' : 'INDISPONIBLE — ce membre a échoué'} (${String(data.error).slice(0, 200)}).\n`;
            } else {
                statusText.textContent = TRANSLATIONS[lang]['lead-thinking-done'];
                statusText.classList.add('ok');
                context += `\n[${teamMemberName(labels, member)} (${roleLabel})]: ${data.response}\n`;
            }
        } catch (err) {
            if (err && err.name === 'AbortError') throw err;
            statusText.textContent = lang === 'en' ? 'connection error' : 'erreur de connexion';
            statusText.classList.add('err');
            context += `\n[${teamMemberName(labels, member)} (${roleLabel})]: ${lang === 'en' ? 'UNAVAILABLE — connection error' : 'INDISPONIBLE — erreur de connexion'}.\n`;
        }

        card.classList.remove('working');
        badge.textContent = TRANSLATIONS[lang]['status-done'];
        badge.className = 'agent-badge done';

        completedCount++;
        teamProgress.textContent = `${completedCount}/${workers.length}`;
        followScroll(agentsLog);
    }

    // Workers done — stop the animation, keep their statuses for a collapsed recap.
    stopWave(waveCanvas);
    const recapHTML = teamList.innerHTML;
    teamBox.remove();

    if (agentAbort.signal.aborted) throw new DOMException('Stopped', 'AbortError');
    const leadCard = leadAgent.card;
    leadCard.classList.add('working');
    const leadBadge = leadCard.querySelector('.agent-badge');
    leadBadge.textContent = TRANSLATIONS[lang]['status-working'];
    leadBadge.className = 'agent-badge working';

    const leadIsLocal = leadAgent.agent === 'local' || leadAgent.agent === 'gguf';
    // The lead runs the full engine (same tools as Chat and the CLI), so its
    // role prompt must NOT carry the old 4-block text protocol: the engine
    // supplies its own tool protocol and applies the changes server-side.
    const leadRolePrompt = `${ROLE_PROMPTS[leadAgent.role]}\n${AGENT_COLLABORATION_PROMPT}\n${modelIdentity(leadAgent.agent, leadAgent.submodel, lang)}`;
    const leadMessage = lang === 'fr'
        ? `[Tache utilisateur]: ${task}

Voici les contributions et analyses des autres membres de l'equipe :
${context}

En tant que Chef de Projet, synthetise leur travail, prends les decisions finales et formule une reponse unique, structuree, coherente et complete pour l'utilisateur.`
        : `[User task]: ${task}

Here are the contributions and analyses from the other team members:
${context}

As the Project Lead, synthesize their work, make final decisions, and formulate a single, structured, coherent, and complete response for the user.`;

    // Lead writes as a NORMAL chat message (its own bubble), streamed word-by-word,
    // with a collapsed recap of the team's statuses above it.
    const leadBody = addMsg(agentsLog, 'ai', labels[leadAgent.agent], '', true);
    const recapChevron = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    leadBody.innerHTML = `
        <details class="reasoning team-recap">
            <summary><span class="reasoning-spark"></span><span class="reasoning-label">${TRANSLATIONS[lang]['team-thinking-title']}</span>${recapChevron}</summary>
            <div class="reasoning-body team-thinking-list">${recapHTML}</div>
        </details>
        <div class="stream-target"></div>`;
    const streamTarget = leadBody.querySelector('.stream-target');
    startThinking(streamTarget);

    try {
        const data = await callAgentAI(leadAgent.agent, leadAgent.submodel, leadMessage, taskImages, agentAbort.signal, [], {
            rolePrompt: leadRolePrompt
        });
        stopThinking(streamTarget);
        if (data.error) {
            streamTarget.textContent = data.error;
            streamTarget.classList.add('error');
        } else {
            queueMayContinue = true;
            const formatted = formatAIResponse(data.response);
            if (formatted.includes('generated-image')) {
                streamTarget.innerHTML = formatted;
            } else {
                await streamInto(streamTarget, data.response, formatted, null, agentsLog);
            }
            // The engine already applied every edit/write/run server-side, so the
            // response must NOT go through handleAIResponse here — that would
            // apply the same changes a second time.  Show what it did instead.
            if (Array.isArray(data.toolResults) && data.toolResults.length) {
                leadBody.insertAdjacentHTML('beforeend', agentToolResultsHTML(data.toolResults));
                followScroll(agentsLog);
            }
        }
    } catch (err) {
        stopThinking(streamTarget);
        streamTarget.textContent = TRANSLATIONS[lang]['err-conn-lead'] || uiText('Erreur de connexion.');
        streamTarget.classList.add('error');
    }

    leadCard.classList.remove('working');
    leadBadge.textContent = TRANSLATIONS[lang]['status-done'];
    leadBadge.className = 'agent-badge done';
    followScroll(agentsLog);

    // Save this agents session to the (separate) agents history.
    saveConversation('agents');
    } catch (error) {
        addMsg($('#agents-log'), 'system', null, error.name === 'AbortError' ? uiText('Tâche interrompue.') : error.message);
        saveConversation('agents');
    } finally {
        const wasAborted = agentAbort?.signal.aborted;
        agentAbort = null; agentTaskRunning = false;
        sendButton.innerHTML = SEND_ICON; sendButton.classList.remove('stop');
        sendButton.setAttribute('aria-label', 'Envoyer la tâche');
        $('#agents-log').setAttribute('aria-busy', 'false');
        $$('.agent-card.working').forEach(card => card.classList.remove('working'));
        if (queueMayContinue && !wasAborted && pendingAgentQueue.length) {
            const next = takePendingAgentDraft();
            if (next) setTimeout(() => sendAgentTask(next), 0);
        }
    }
}

function handleAgentsSubmit() {
    const input = $('#agents-input');
    const text = input.value.trim();
    if (!text) return;
    if (agentTaskRunning) {
        if (queuePendingAgent(text)) resetInput(input);
        return;
    }
    sendAgentTask(text);
    resetInput(input);
}
$('#agents-input').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleAgentsSubmit();
    }
});
$('#agents-send-btn').addEventListener('click', () => {
    if (agentTaskRunning) { agentAbort?.abort(); return; }
    handleAgentsSubmit();
});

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
                ((name === 'href' || name === 'src') && !/^(https?:\/\/|data:image\/(?:png|jpeg|gif|webp);base64,)/i.test(attr.value))) node.removeAttribute(attr.name);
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
        } catch {}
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
        } catch {}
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

// ==========================================================
//  ATTACHMENTS (images / files) — chat + agents
// ==========================================================
function fileExtLabel(name) {
    const parts = (name || '').split('.');
    return parts.length > 1 ? parts.pop().toUpperCase().slice(0, 4) : 'TXT';
}

function renderAttachments() {
    ['#chat-attachments', '#agents-attachments'].forEach(sel => {
        const bar = $(sel);
        if (!bar) return;
        bar.innerHTML = '';
        bar.classList.toggle('has-items', state.attachments.length > 0);
        state.attachments.forEach((att, idx) => {
            const chip = document.createElement('div');
            chip.className = 'attach-chip';
            if (att.isImage) {
                chip.innerHTML = `<div class="attach-thumb"><img src="${att.dataUrl}" alt=""></div>`;
            } else {
                chip.innerHTML = `<div class="attach-thumb file"><span class="file-ext">${att.ext}</span></div>`;
            }
            const name = document.createElement('span');
            name.className = 'attach-name';
            name.textContent = att.name;
            chip.appendChild(name);

            const rm = document.createElement('button');
            rm.className = 'attach-remove';
            rm.textContent = '×';
            rm.title = (state.language === 'en') ? 'Remove' : 'Retirer';
            rm.addEventListener('click', () => {
                state.attachments.splice(idx, 1);
                renderAttachments();
            });
            chip.appendChild(rm);
            bar.appendChild(chip);
        });
    });
}

// Text of office documents (zip of XML), unpacked in the page.
async function zaalisOfficeText(file) {
    const data = new Uint8Array(await file.arrayBuffer()), view = new DataView(data.buffer);
    let end = data.length - 22;
    while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
    if (end < 0) return null;
    let offset = view.getUint32(end + 16, true), out = '';
    const wanted = /^(word\/document\.xml|content\.xml|ppt\/slides\/slide\d+\.xml|xl\/sharedStrings\.xml|xl\/worksheets\/sheet\d+\.xml)$/;
    for (let n = view.getUint16(end + 10, true); n > 0 && out.length < 400000; n--) {
        const method = view.getUint16(offset + 10, true), size = view.getUint32(offset + 20, true);
        const nameLength = view.getUint16(offset + 28, true), local = view.getUint32(offset + 42, true);
        const name = new TextDecoder().decode(data.subarray(offset + 46, offset + 46 + nameLength));
        offset += 46 + nameLength + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
        if (!wanted.test(name)) continue;
        const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        let part = new Blob([data.subarray(start, start + size)]);
        if (method === 8) part = await new Response(part.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
        out += (await part.text()).replace(/<\/(w:p|a:p|text:p|row|si)>/g, '\n').replace(/<[^>]+>/g, ' ')
            .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
            .replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n');
    }
    return out.trim() || null;
}

// Text of a file, or null when it is not readable as text.
async function zaalisFileText(file) {
    if (file.size > 20 * 1024 * 1024) return null;
    try {
        if (/\.(docx|xlsx|pptx|odt|ods|odp)$/i.test(file.name)) return await zaalisOfficeText(file);
        if (/\.pdf$/i.test(file.name)) return null;
        const head = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
        return head.includes(0) ? null : await file.text();
    } catch { return null; }
}

// `path` is set for project files: the AI can then work on the file on disk.
function addAttachment(file, path) {
    if (!file) return;
    const ext = fileExtLabel(file.name), name = path || file.name;
    if (file.type && file.type.startsWith('image/') && file.type !== 'image/svg+xml') {
        // Read as a data URL so we have base64 for both the preview and the API.
        const reader = new FileReader();
        reader.onload = () => {
            const images = chatImagesAllowed() || agentsImagesAllowed();
            state.attachments.push(images
                ? { name, ext, isImage: true, mime: file.type, dataUrl: String(reader.result || '') }
                : { name, ext, isImage: false, content: `[Image « ${name} » non envoyée : le modèle choisi ne lit pas les images.]` });
            renderAttachments();
        };
        reader.readAsDataURL(file);
    } else {
        zaalisFileText(file).then(text => {
            const size = Math.max(1, Math.round(file.size / 1024));
            const content = text == null
                ? `[Fichier non textuel « ${name} » (${file.type || ext}, ${size} Ko) : son contenu n'est pas inclus.${path ? ' Il est dans le projet à ce chemin.' : ''}]`
                : text.length > 200000 ? text.slice(0, 200000) + '\n[… fichier tronqué]' : text;
            state.attachments.push({ name, ext, isImage: false, content });
            renderAttachments();
        });
    }
}

// Build the AI payload from attachments (text injected into the message,
// images returned as base64 for the vision APIs), then clear them.
function consumeAttachments() {
    if (!state.attachments.length) return { aiText: '', names: [], images: [], attachments: [] };
    const attachments = state.attachments.slice();
    let aiText = '';
    const names = [];
    const images = [];
    state.attachments.forEach(att => {
        names.push(att.name);
        if (att.isImage) {
            const base64 = (att.dataUrl || '').split(',')[1] || '';
            if (base64) images.push({ mime: att.mime || 'image/png', data: base64 });
        } else {
            aiText += `\n[Fichier joint: ${att.name}]\n\`\`\`${att.ext.toLowerCase()}\n${att.content || ''}\n\`\`\`\n`;
        }
    });
    state.attachments = [];
    renderAttachments();
    return { aiText, names, images, attachments };
}

// Build a compact project context (file tree + open file) so the AI can
// analyse the project directly, without having to run shell commands.
// `isLocal` = true produces a trimmed context to save tokens on Ollama.
async function projectContext(isLocal) {
    if (!state.projectRoot) return '';
    try {
        const res = await fetch(`/api/tree?root=${encodeURIComponent(state.projectRoot)}`);
        if (!res.ok) return '';
        const data = await res.json();
        let files = data.files || [];
        if (!files.length) return '';

        // For local models, limit the tree to 120 entries max to save tokens.
        const maxFiles = isLocal ? 120 : 600;
        if (files.length > maxFiles) {
            files = files.slice(0, maxFiles);
            data.truncated = true;
        }

        let ctx = `\n\n[CONTEXTE DU PROJET — racine: ${state.projectRoot}]\nArborescence:\n${files.join('\n')}`;
        if (data.truncated) ctx += '\n(liste tronquée)';
        if (state.activeFile && state.openFiles[state.activeFile]) {
            const c = state.openFiles[state.activeFile].content || '';
            // Local models: 3000 chars max; cloud models: 8000.
            const maxChars = isLocal ? 3000 : 8000;
            ctx += `\n\n[Fichier ouvert: ${state.activeFile}]\n\`\`\`\n${c.slice(0, maxChars)}\n\`\`\``;
        }
        return ctx;
    } catch { return ''; }
}

function setupAttachMenu(btnId, menuId) {
    const btn = $('#' + btnId), menu = $('#' + menuId);
    if (!btn || !menu) return;
    btn.addEventListener('click', e => {
        e.stopPropagation();
        $$('.attach-menu.open').forEach(m => { if (m !== menu) m.classList.remove('open'); });
        menu.classList.toggle('open');
    });
    menu.querySelectorAll('button[data-attach]').forEach(item => {
        item.addEventListener('click', () => {
            if (item.dataset.attach === 'image' && item.classList.contains('disabled')) {
                const lang = state.language || 'fr';
                addMsg($(menuId === 'agents-attach-menu' ? '#agents-log' : '#chat-messages'), 'system', null,
                    lang === 'en' ? 'The selected model does not support images.'
                                  : "Le modèle sélectionné ne supporte pas les images.");
                menu.classList.remove('open');
                return;
            }
            const input = $('#attach-input');
            input.accept = item.dataset.attach === 'image' ? 'image/*' : '';
            input.click();
            menu.classList.remove('open');
        });
    });
}
setupAttachMenu('chat-attach-btn', 'chat-attach-menu');
setupAttachMenu('agents-attach-btn', 'agents-attach-menu');
document.addEventListener('click', () => {
    $$('.attach-menu.open').forEach(m => m.classList.remove('open'));
    $$('.mode-dropdown.open').forEach(m => m.classList.remove('open'));
});

const attachInput = $('#attach-input');
if (attachInput) attachInput.addEventListener('change', e => {
    [...e.target.files].forEach(addAttachment);
    e.target.value = '';
});

// --- Vision (image) compatibility per model (from official provider docs) ---
function isVisionCompatible(model, submodel) {
    const s = (submodel || '').toLowerCase();
    switch (model) {
        case 'gemini': return true;                 // Gemini: fully multimodal
        case 'claude': return true;                 // Claude 3/3.5/3.7/4.x: vision
        case 'codex':                               // OpenAI: vision except the *-mini reasoning models
            return !(s.includes('o3-mini') || s.includes('o1-mini'));
        case 'grok':  return s.includes('grok-4');  // xAI: Grok 4 has vision, Grok 3 does not
        case 'mistral': return false;                 // current text/code catalog has no vision model
        case 'kimi': return true;                     // K3 and current K2.x API models are multimodal
        case 'local': return /llava|vision|bakllava/.test(s); // Ollama: only vision models
        case 'gguf': return /llava|vision|bakllava/.test(s);  // GGUF: only vision-capable local models
        default:
            // OpenAI-compatible gateways: same rule as compat-providers.js.
            if (model === 'compat:chatgpt') return true;
            if (model === 'compat:xai-sub') return true;
            if (model === 'compat:minimax-sub') return /^minimax-m3/i.test(s);
            return String(model || '').startsWith('compat:')
                && /(^|[-/_.])(vl|vision|omni)([-/_.]|$)|glm-5v|gemini|claude|gpt-[56]/.test(s);
    }
}
function chatImagesAllowed() {
    return isVisionCompatible(modelSelect.value, submodelSelect.value);
}
function agentsImagesAllowed() {
    const members = activeTeamMembers();
    if (!members.length) return false;
    return members.every(({ agent, submodel }) => isVisionCompatible(agent, submodel));
}
function updateAttachAvailability() {
    const setMenu = (menuId, allowed) => {
        const menu = $('#' + menuId);
        if (!menu) return;
        const imgBtn = menu.querySelector('button[data-attach="image"]');
        if (imgBtn) {
            imgBtn.classList.toggle('disabled', !allowed);
            imgBtn.title = allowed ? '' : ((state.language === 'en')
                ? 'Model not compatible with images' : 'Modèle non compatible avec les images');
        }
    };
    const chatAllowed = chatImagesAllowed();
    const agentsAllowed = agentsImagesAllowed();
    setMenu('chat-attach-menu', chatAllowed);
    setMenu('agents-attach-menu', agentsAllowed);

    // If the active view's model can't take images, drop any staged image.
    const agentsActive = $('#view-agents') && $('#view-agents').classList.contains('active');
    const allowedHere = agentsActive ? agentsAllowed : chatAllowed;
    if (!allowedHere && state.attachments.some(a => a.isImage)) {
        state.attachments = state.attachments.filter(a => !a.isImage);
        renderAttachments();
    }
}

const REASONING_SHORT_LABELS = { default: 'AUTO', persistent: 'PERS.', off: 'OFF', none: 'OFF', minimal: 'MIN', low: 'LOW', medium: 'MED', high: 'HIGH', xhigh: 'XHIGH', max: 'MAX', ultra: 'ULTRA' };

// Levels come from /api/model-capabilities (cached by workspace.js) on the
// runtime's 0..4 scale. An empty list means the model reasons natively or not
// at all: nothing is adjustable, so the slider stays locked.
function reasoningLevels() {
    const { model, submodel } = reasoningContext();
    const caps = window.ZaalisWorkspace?.getCapabilities(model, submodel);
    return caps?.reasoning?.supported && Array.isArray(caps.reasoning.levels) ? caps.reasoning.levels : [];
}

// Determine which agent acts as the lead (chef de projet) right now.
function currentLeadAgent() {
    const agents = activeTeamMembers().map(({ agent, submodel, role }) => ({ model: agent, submodel, role }));
    if (agents.length === 0) return null;
    const lead = agents.find(a => a.role === 'lead') || agents[0];
    return { model: lead.model, submodel: lead.submodel };
}

// The reasoning slider follows the chat model, or the LEAD agent in agents mode.
function reasoningContext() {
    const agentsActive = $('#view-agents') && $('#view-agents').classList.contains('active');
    if (agentsActive) {
        const lead = currentLeadAgent();
        if (lead) return lead;
    }
    return { model: modelSelect.value, submodel: submodelSelect.value };
}

function reasoningLevelIndex(levels) {
    return Math.max(0, levels.findIndex(level => Number(level.value) === Number(state.reasoningLevel)));
}

function updateSliderVisuals() {
    const sliderBar = $('#reasoning-slider-bar');
    if (!sliderBar) return;
    const levels = reasoningLevels();
    const index = reasoningLevelIndex(levels);
    const handle = sliderBar.querySelector('.slider-handle');
    if (handle) handle.style.top = (levels.length > 1 ? (1 - index / (levels.length - 1)) * 100 : 100) + '%';
    sliderBar.querySelectorAll('.slider-notch, .slider-dot').forEach(node => {
        node.classList.toggle('active', levels.length > 1 && Number(node.dataset.index) === index);
    });
    if (levels.length) {
        sliderBar.setAttribute('aria-valuenow', String(index));
        sliderBar.setAttribute('aria-valuetext', levels[index].label || levels[index].id);
    } else {
        sliderBar.removeAttribute('aria-valuenow');
        sliderBar.removeAttribute('aria-valuetext');
    }
}

// Rebuilds the notches for the selected model; called whenever its
// capabilities arrive (workspace.js refreshCapabilities).
function renderReasoningSlider(caps) {
    const sliderBar = $('#reasoning-slider-bar');
    if (!sliderBar) return;
    const track = sliderBar.querySelector('.slider-track');
    const handle = sliderBar.querySelector('.slider-handle');
    const tooltip = sliderBar.querySelector('.reasoning-tooltip');
    const lang = state.language || 'fr';
    const levels = caps?.reasoning?.supported && Array.isArray(caps.reasoning.levels) ? caps.reasoning.levels : [];
    const shown = levels.length ? levels : [{ id: 'off', label: 'OFF', value: 0 }];

    sliderBar.querySelectorAll('.slider-notch').forEach(n => n.remove());
    track.querySelectorAll('.slider-dot').forEach(d => d.remove());
    shown.forEach((level, index) => {
        const fromTop = shown.length > 1 ? 1 - index / (shown.length - 1) : 1;
        const notch = document.createElement('div');
        notch.className = 'slider-notch';
        if (shown.length > 1 && index === shown.length - 1) notch.classList.add('notch-max');
        notch.dataset.index = index;
        notch.textContent = REASONING_SHORT_LABELS[level.id] || String(level.label || level.id).toUpperCase();
        notch.title = level.label || level.id;
        notch.style.top = `calc(28px + ${fromTop * 128}px)`;
        sliderBar.insertBefore(notch, track);

        const dot = document.createElement('div');
        dot.className = 'slider-dot';
        dot.dataset.index = index;
        dot.style.top = (fromTop * 100) + '%';
        track.insertBefore(dot, handle);
    });

    sliderBar.classList.toggle('locked', levels.length < 2);
    sliderBar.title = caps?.provider === 'gguf'
        ? uiText('Effort demandé au moteur ; le modèle peut ignorer certains niveaux. Ultra est transmis comme max.')
        : '';
    sliderBar.setAttribute('aria-disabled', String(levels.length < 2));
    if (levels.length > 1) {
        sliderBar.setAttribute('aria-valuemin', '0');
        sliderBar.setAttribute('aria-valuemax', String(levels.length - 1));
    } else {
        sliderBar.removeAttribute('aria-valuemin');
        sliderBar.removeAttribute('aria-valuemax');
    }
    if (tooltip) {
        tooltip.textContent = caps?.reasoning?.mode === 'native'
            ? (lang === 'en' ? 'Native reasoning, not adjustable' : 'Raisonnement natif, non réglable')
            : (TRANSLATIONS[lang]?.['incompatible-tooltip'] || uiText('Modèle incompatible'));
    }
    updateSliderVisuals();
}

function checkReasoningCompatibility() {
    window.ZaalisWorkspace?.refreshCapabilities();
}

function initReasoningSlider() {
    const sliderBar = $('#reasoning-slider-bar');
    if (!sliderBar) return;
    const handle = sliderBar.querySelector('.slider-handle');
    const track = sliderBar.querySelector('.slider-track');
    sliderBar.setAttribute('role', 'slider');
    sliderBar.setAttribute('aria-label', state.language === 'en' ? 'Reasoning level' : 'Niveau de raisonnement');
    sliderBar.tabIndex = 0;

    let tooltipTimeout = null;
    function showIncompatibleTooltip() {
        sliderBar.classList.add('show-tooltip');
        if (tooltipTimeout) clearTimeout(tooltipTimeout);
        tooltipTimeout = setTimeout(() => sliderBar.classList.remove('show-tooltip'), 2000);
    }

    function indexAt(clientY, levels) {
        const rect = track.getBoundingClientRect();
        const fromTop = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
        return Math.round((1 - fromTop) * (levels.length - 1));
    }

    function preview(index) {
        sliderBar.querySelectorAll('.slider-notch, .slider-dot').forEach(node => {
            node.classList.toggle('active', Number(node.dataset.index) === index);
        });
    }

    function commit(levels, index) {
        state.reasoningLevel = Number(levels[index].value);
        state.config.defaultReasoning = state.reasoningLevel; // resumed at the next start
        updateSliderVisuals();
        window.ZaalisWorkspace?.syncReasoning();
        saveState();
    }

    sliderBar.addEventListener('keydown', e => {
        const levels = reasoningLevels();
        if (levels.length < 2) return;
        const current = reasoningLevelIndex(levels);
        const target = ({ ArrowUp: current + 1, ArrowRight: current + 1,
            ArrowDown: current - 1, ArrowLeft: current - 1,
            Home: 0, End: levels.length - 1 })[e.key];
        if (target === undefined) return;
        e.preventDefault();
        commit(levels, Math.max(0, Math.min(levels.length - 1, target)));
    });
    sliderBar.addEventListener('wheel', e => {
        const levels = reasoningLevels();
        if (levels.length < 2) return;
        e.preventDefault();
        const current = reasoningLevelIndex(levels);
        commit(levels, Math.max(0, Math.min(levels.length - 1, current + (e.deltaY < 0 ? 1 : -1))));
    }, { passive: false });

    let dragging = false;
    sliderBar.addEventListener('mousedown', e => {
        const levels = reasoningLevels();
        if (sliderBar.classList.contains('locked') || levels.length < 2) {
            showIncompatibleTooltip();
            return;
        }
        e.preventDefault();
        const notch = e.target.closest('.slider-notch');
        if (notch) {
            commit(levels, Number(notch.dataset.index));
            return;
        }
        dragging = true;
        handle.classList.add('dragging');
        onMouseMove(e);
        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
    });

    function onMouseMove(e) {
        if (!dragging) return;
        const levels = reasoningLevels();
        if (levels.length < 2) return;
        const rect = track.getBoundingClientRect();
        handle.style.top = (Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) * 100) + '%';
        preview(indexAt(e.clientY, levels));
    }

    function onMouseUp(e) {
        if (!dragging) return;
        dragging = false;
        handle.classList.remove('dragging');
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        const levels = reasoningLevels();
        if (levels.length < 2) { updateSliderVisuals(); return; }
        commit(levels, indexAt(e.clientY, levels));
    }
}

// ==========================================================
//  VOICE DICTATION (SPEECH-TO-TEXT)
// ==========================================================
// The microphone is recorded here and transcribed on this PC by the local
// server (/api/stt, whisper.cpp). The browser's own SpeechRecognition cannot be
// used: the embedded WebView exposes the API but has no speech service behind
// it, so a click on the microphone used to fail without a word.
const DICTATION_SAMPLE_RATE = 16000;
const DICTATION_MAX_MS = 3 * 60 * 1000;
// The speech model is downloaded once; the user is told a single time that
// Windows' recognizer stands in until it is there.
let dictationModelNoticeShown = false;

// Any recorded audio as the 16 kHz mono 16-bit WAV the server expects.
async function dictationWav(blob) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const decoder = new AudioCtx();
    let decoded;
    try { decoded = await decoder.decodeAudioData(await blob.arrayBuffer()); }
    finally { decoder.close().catch(() => {}); }
    const frames = Math.max(1, Math.ceil(decoded.duration * DICTATION_SAMPLE_RATE));
    const offline = new OfflineAudioContext(1, frames, DICTATION_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    const samples = (await offline.startRendering()).getChannelData(0);
    const wav = new DataView(new ArrayBuffer(44 + samples.length * 2));
    const ascii = (offset, text) => { for (let i = 0; i < text.length; i++) wav.setUint8(offset + i, text.charCodeAt(i)); };
    ascii(0, 'RIFF'); wav.setUint32(4, 36 + samples.length * 2, true); ascii(8, 'WAVE');
    ascii(12, 'fmt '); wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 1, true);
    wav.setUint32(24, DICTATION_SAMPLE_RATE, true); wav.setUint32(28, DICTATION_SAMPLE_RATE * 2, true);
    wav.setUint16(32, 2, true); wav.setUint16(34, 16, true);
    ascii(36, 'data'); wav.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
        const value = Math.max(-1, Math.min(1, samples[i]));
        wav.setInt16(44 + i * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
    }
    return new Blob([wav.buffer], { type: 'audio/wav' });
}
function dictationBase64(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(',') + 1));
        reader.onerror = () => reject(reader.error || new Error('read'));
        reader.readAsDataURL(blob);
    });
}

function setupVoiceRecognition(btnId, textareaId) {
    const btn = $('#' + btnId);
    const textarea = $('#' + textareaId);
    if (!btn || !textarea) return;
    const area = textarea.closest('.chat-input-area');

    const supported = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder
        && (window.AudioContext || window.webkitAudioContext) && window.OfflineAudioContext);
    if (!supported) {
        btn.style.display = 'none';
        return;
    }

    const say = (fr, en) => (state.language === 'en' ? en : fr);
    const notify = message => { if (typeof showToast === 'function') showToast('', message, { icon: '!', duration: 6000 }); };

    // 'idle' | 'starting' | 'recording' | 'transcribing'
    let phase = 'idle';
    let recorder = null;
    let stream = null;
    let limit = null;
    let audioContext = null;
    let frame = null;
    let requestId = 0;
    let transcriptController = null;
    let finishAction = 'draft';

    const overlay = document.createElement('div');
    overlay.className = 'voice-capture';
    overlay.hidden = true;
    overlay.setAttribute('role', 'group');
    overlay.setAttribute('aria-label', say(uiText('Dictée vocale'), 'Voice dictation'));
    const action = (name, title, svg) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `voice-capture-action voice-capture-${name}`;
        button.title = title;
        button.setAttribute('aria-label', title);
        button.innerHTML = svg;
        return button;
    };
    const cancel = action('cancel', say(uiText('Annuler la dictée'), 'Cancel dictation'), '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>');
    const stop = action('stop', say(uiText('Arrêter et écrire le texte'), 'Stop and insert text'), '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>');
    const send = action('send', say(uiText('Transcrire et envoyer'), 'Transcribe and send'), '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5m-7 7 7-7 7 7"/></svg>');
    const waveform = document.createElement('div');
    waveform.className = 'voice-capture-wave';
    waveform.setAttribute('aria-hidden', 'true');
    const bars = Array.from({ length: 88 }, () => {
        const bar = document.createElement('i');
        waveform.appendChild(bar);
        return bar;
    });
    overlay.append(cancel, waveform, stop, send);
    area.appendChild(overlay);

    function stopVisualizer() {
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        if (audioContext) audioContext.close().catch(() => {});
        audioContext = null;
    }
    function startVisualizer(media) {
        try {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            audioContext = new AudioCtx();
            const analyser = audioContext.createAnalyser();
            analyser.fftSize = 1024;
            analyser.smoothingTimeConstant = 0.7;
            audioContext.createMediaStreamSource(media).connect(analyser);
            const samples = new Uint8Array(analyser.fftSize);
            let previous = 0;
            bars.forEach(bar => { bar.style.height = '4px'; });
            const draw = () => {
                if (phase !== 'recording') return;
                analyser.getByteTimeDomainData(samples);
                let power = 0;
                for (const sample of samples) { const value = (sample - 128) / 128; power += value * value; }
                const level = Math.min(1, Math.sqrt(power / samples.length) * 7);
                previous = previous * 0.62 + level * 0.38;
                for (let i = 0; i < bars.length - 1; i++) bars[i].style.height = bars[i + 1].style.height;
                bars[bars.length - 1].style.height = `${Math.round(4 + previous * 25)}px`;
                frame = requestAnimationFrame(draw);
            };
            frame = requestAnimationFrame(draw);
        } catch { stopVisualizer(); }
    }

    function setPhase(next) {
        phase = next;
        const active = next !== 'idle';
        area.classList.toggle('voice-capture-active', active);
        overlay.hidden = !active;
        stop.disabled = next !== 'recording';
        send.disabled = next !== 'recording';
        waveform.classList.toggle('voice-capture-waiting', next === 'transcribing' || next === 'starting');
        btn.classList.toggle('recording', next === 'recording');
        btn.classList.toggle('transcribing', next === 'transcribing');
        btn.setAttribute('aria-pressed', String(next === 'recording'));
        textarea.classList.toggle('recording-text', next === 'recording' || next === 'transcribing');
        btn.title = next === 'recording' ? say(uiText('Enregistrement… cliquer pour arrêter'), 'Recording… click to stop')
            : next === 'transcribing' ? say(uiText('Transcription en cours…'), 'Transcribing…')
            : say(uiText('Activer la dictée vocale'), 'Start voice dictation');
    }
    function releaseMicrophone() {
        clearTimeout(limit);
        stopVisualizer();
        if (stream) stream.getTracks().forEach(track => track.stop());
        stream = null;
        recorder = null;
    }

    async function transcribe(blob, action, id) {
        setPhase('transcribing');
        transcriptController = new AbortController();
        try {
            if (!blob.size) throw Object.assign(new Error('empty'), { quiet: true });
            const audio = await dictationBase64(await dictationWav(blob));
            if (id !== requestId) return;
            const res = await fetch('/api/stt', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ audio, language: state.language === 'en' ? 'en' : 'fr' }),
                signal: transcriptController.signal
            });
            const data = await res.json().catch(() => ({}));
            if (id !== requestId) return;
            if (!res.ok) throw new Error(data.hint || data.error || say(uiText('La transcription a échoué.'), 'Transcription failed.'));
            if (data.pull && !dictationModelNoticeShown) {
                dictationModelNoticeShown = true;
                const percent = data.pull.total ? Math.floor(data.pull.completed / data.pull.total * 100) : 0;
                notify(say(`Le modèle de dictée se télécharge (${percent} %). En attendant, la reconnaissance vocale de Windows, moins précise, est utilisée.`,
                    `The dictation model is downloading (${percent}%). Until then the less accurate Windows recognizer is used.`));
            }
            const heard = String(data.text || '').trim();
            if (!heard) throw Object.assign(new Error('silence'), { quiet: true });
            // Appended to what the field holds now: the user may have typed meanwhile.
            const current = textarea.value;
            textarea.value = current + (current && !/\s$/.test(current) ? ' ' : '') + heard;
            autoGrow(textarea);
            textarea.dispatchEvent(new Event('input'));
            setPhase('idle');
            if (action === 'send') {
                if (textareaId === 'chat-input') handleChatSubmit();
                else handleAgentsSubmit();
            } else textarea.focus();
        } catch (error) {
            if (id === requestId && error.name !== 'AbortError') notify(error.quiet ? say(uiText('Aucune parole détectée.'), 'No speech detected.')
                : (error.message || say(uiText('La transcription a échoué.'), 'Transcription failed.')));
        } finally {
            if (id === requestId) { transcriptController = null; setPhase('idle'); }
        }
    }

    async function startRecording() {
        const id = ++requestId;
        setPhase('starting');
        try {
            const media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
            if (id !== requestId) { media.getTracks().forEach(track => track.stop()); return; }
            stream = media;
        } catch (error) {
            if (id !== requestId) return;
            setPhase('idle');
            const name = error && error.name;
            notify(name === 'NotFoundError' || name === 'OverconstrainedError' ? say(uiText('Aucun microphone détecté sur ce PC.'), 'No microphone found on this PC.')
                : name === 'NotAllowedError' || name === 'SecurityError' ? say(uiText('Microphone bloqué : autorisez l’accès au micro pour les applications de bureau (Paramètres Windows › Confidentialité et sécurité › Microphone).'), 'Microphone blocked: allow microphone access for desktop apps (Windows Settings › Privacy & security › Microphone).')
                : say(uiText('Le microphone est inutilisable pour le moment (déjà pris par une autre application ?).'), 'The microphone cannot be used right now (in use by another app?).'));
            return;
        }
        const chunks = [];
        try {
            recorder = new MediaRecorder(stream);
        } catch (error) {
            releaseMicrophone();
            setPhase('idle');
            notify(say(uiText('L’enregistrement audio n’est pas disponible.'), 'Audio recording is not available.'));
            return;
        }
        const activeRecorder = recorder;
        activeRecorder.addEventListener('dataavailable', event => { if (id === requestId && event.data && event.data.size) chunks.push(event.data); });
        activeRecorder.addEventListener('stop', () => {
            // MediaRecorder dispatches stop asynchronously. An old cancelled
            // session must not release the microphone of a newer recording.
            if (id !== requestId) return;
            const blob = new Blob(chunks, { type: activeRecorder.mimeType || 'audio/webm' });
            releaseMicrophone();
            if (finishAction !== 'cancel') transcribe(blob, finishAction, id);
        }, { once: true });
        activeRecorder.addEventListener('error', () => {
            if (id !== requestId) return;
            cancelRecording();
            notify(say(uiText('L’enregistrement audio a été interrompu.'), 'Audio recording was interrupted.'));
        });
        try { activeRecorder.start(); }
        catch { releaseMicrophone(); setPhase('idle'); notify(say(uiText('L’enregistrement audio n’est pas disponible.'), 'Audio recording is not available.')); return; }
        setPhase('recording');
        startVisualizer(stream);
        // Lets the server fetch its speech model while the user is speaking.
        fetch('/api/voice-status').catch(() => {});
        limit = setTimeout(() => stopRecording('draft'), DICTATION_MAX_MS);
    }

    function stopRecording(action = 'draft') {
        if (phase !== 'recording' || !recorder) return;
        finishAction = action;
        clearTimeout(limit);
        try { recorder.stop(); setPhase('transcribing'); } catch { releaseMicrophone(); setPhase('idle'); }
    }

    function cancelRecording() {
        requestId++;
        if (transcriptController) transcriptController.abort();
        transcriptController = null;
        finishAction = 'cancel';
        if (recorder && recorder.state !== 'inactive') try { recorder.stop(); } catch {}
        releaseMicrophone();
        setPhase('idle');
        textarea.focus();
    }

    cancel.addEventListener('click', cancelRecording);
    stop.addEventListener('click', () => stopRecording('draft'));
    send.addEventListener('click', () => stopRecording('send'));
    window.addEventListener('zaalis-conversation-change', () => { if (phase !== 'idle') cancelRecording(); });

    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (phase === 'recording') stopRecording('draft');
        else if (phase === 'idle') startRecording();
    });
    setPhase('idle');
}

// Initialize Voice Recognition
setupVoiceRecognition('chat-voice-btn', 'chat-input');
setupVoiceRecognition('agents-voice-btn', 'agents-input');

// ==========================================================
//  INTEGRATED TERMINAL
// ==========================================================
// A real shell (PTY) docked at the bottom of the IDE. The session lives on the
// server and survives panel closes, so output is never lost mid-command.
let terminalSessionId = null;
let terminalStream = null;
let terminalSessionOrigin = null;

function cleanTerminalOutput(value) {
    // A preformatted DOM node does not interpret terminal control codes; strip
    // SGR, bracketed-paste and title sequences so prompts stay readable.
    return String(value || '')
        .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, '')
        .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/\r(?!\n)/g, '');
}

function appendTerminalOutput(value) {
    const output = $('#terminal-output');
    if (!output) return;
    output.textContent = (output.textContent + cleanTerminalOutput(value)).slice(-512 * 1024);
    output.scrollTop = output.scrollHeight;
}

async function attachIntegratedTerminal(id) {
    if (!id) return;
    terminalSessionId = id;
    const panel = $('#integrated-terminal');
    panel.classList.remove('hidden');
    if (terminalStream) terminalStream.close();
    const snap = await fetch(`/api/terminal/sessions/${encodeURIComponent(id)}`).then(r => r.json());
    terminalSessionOrigin = snap.origin || 'agent';
    $('#terminal-cwd').textContent = snap.cwd || '';
    $('#terminal-output').textContent = cleanTerminalOutput(snap.output);
    terminalStream = new EventSource(`/api/terminal/sessions/${encodeURIComponent(id)}/stream`);
    terminalStream.addEventListener('snapshot', (e) => {
        try { const data = JSON.parse(e.data); $('#terminal-cwd').textContent = data.cwd || ''; $('#terminal-output').textContent = cleanTerminalOutput(data.output); } catch {}
    });
    terminalStream.addEventListener('data', (e) => { try { appendTerminalOutput(JSON.parse(e.data)); } catch { appendTerminalOutput(e.data); } });
    terminalStream.addEventListener('exit', () => appendTerminalOutput(uiText('\n[terminal fermé]\n')));
    $('#terminal-input').focus();
}

async function openIntegratedTerminal() {
    const created = await fetch('/api/terminal/sessions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: state.projectRoot })
    }).then(r => r.json());
    if (!created || created.error) throw new Error((created && created.error) || 'Terminal indisponible');
    await attachIntegratedTerminal(created.id);
}

const openTerminalBtn = $('#open-integrated-terminal');
if (openTerminalBtn) openTerminalBtn.addEventListener('click', () => {
    // Already open: the button just puts the cursor back in it.
    if (terminalSessionId) { $('#integrated-terminal').classList.remove('hidden'); $('#terminal-input').focus(); return; }
    openIntegratedTerminal().catch((err) => toast(err.message || 'Terminal indisponible'));
});

const terminalInput = $('#terminal-input');
if (terminalInput) terminalInput.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    e.preventDefault();
    if (!terminalSessionId) {
        try { await openIntegratedTerminal(); } catch (err) { toast(err.message || 'Terminal indisponible'); return; }
    }
    const value = terminalInput.value;
    terminalInput.value = '';
    await fetch(`/api/terminal/sessions/${encodeURIComponent(terminalSessionId)}/input`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: value + '\r' })
    });
});

const terminalCloseBtn = $('#terminal-close-btn');
if (terminalCloseBtn) terminalCloseBtn.addEventListener('click', async () => {
    if (terminalStream) { terminalStream.close(); terminalStream = null; }
    if (terminalSessionId) { try { await fetch(`/api/terminal/sessions/${encodeURIComponent(terminalSessionId)}`, { method: 'DELETE' }); } catch {} }
    terminalSessionId = null; terminalSessionOrigin = null;
    $('#integrated-terminal').classList.add('hidden');
});

// Switching the shell in Settings restarts a terminal the user opened himself
// (an agent-owned session keeps running so its command is not interrupted).
document.addEventListener('terminal-profile-changed', async () => {
    if (terminalSessionOrigin !== 'user' || !terminalSessionId) return;
    const oldId = terminalSessionId;
    if (terminalStream) { terminalStream.close(); terminalStream = null; }
    terminalSessionId = null; terminalSessionOrigin = null;
    try { await fetch(`/api/terminal/sessions/${encodeURIComponent(oldId)}`, { method: 'DELETE' }); } catch {}
    try { await openIntegratedTerminal(); } catch (err) { toast(err.message || 'Terminal indisponible'); }
});
