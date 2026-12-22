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

