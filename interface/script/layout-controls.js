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
