/* Editor surface: an agent panel in the spirit of Antigravity.
 * The composer keeps only "+", the model pill and Send. Everything else
 * moves: work mode, PC control, voice and team go in the "+" menu, the Git
 * branch goes in the editor status bar, the colony stays in the right rail.
 * The original controls stay in the DOM (hidden), so their own handlers,
 * state and shortcuts keep working: the menu entries only press them. */
(() => {
    'use strict';
    if (new URLSearchParams(location.search).get('surface') !== 'editor') return;
    const byId = id => document.getElementById(id);
    const text = (fr, en) => state.language === 'en' ? en : fr;
    document.body.classList.add('ec-editor-composer');

    const ICONS = {
        image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>',
        file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
        computer: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/><circle cx="12" cy="10.5" r="2"/>',
        mic: '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/>',
        team: '<circle cx="9" cy="8" r="3"/><path d="M3 20a6 6 0 0 1 12 0"/><circle cx="17" cy="9" r="2.4"/><path d="M15.5 14.2A5 5 0 0 1 21 19"/>',
        check: '<path d="m5 12 5 5 9-10"/>',
    };
    const svg = name => `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
    function item(menu, label, iconHtml, onClick, extra = '') {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'ec-item ' + extra;
        row.innerHTML = `<span class="ec-icon">${iconHtml}</span><span class="ec-label"></span><span class="ec-state"></span>`;
        row.querySelector('.ec-label').textContent = label;
        row.addEventListener('click', event => {
            event.stopPropagation();
            menu.classList.remove('open');
            onClick();
        });
        return row;
    }
    function heading(label) {
        const node = document.createElement('p');
        node.className = 'ec-heading';
        node.textContent = label;
        return node;
    }
    function rule() { const node = document.createElement('div'); node.className = 'ec-rule'; return node; }

    function enhance(viewId, prefix) {
        const view = byId(viewId);
        const menu = byId(prefix + '-attach-menu');
        const plus = byId(prefix + '-attach-btn');
        if (!view || !menu || !plus) return;
        menu.classList.add('ec-menu');
        // Relabel the existing attach entries in the menu's own style.
        for (const entry of menu.querySelectorAll('button[data-attach]')) {
            const kind = entry.dataset.attach;
            const label = entry.querySelector('span')?.textContent || entry.textContent.trim();
            entry.classList.add('ec-item');
            entry.innerHTML = `<span class="ec-icon">${svg(kind === 'image' ? 'image' : 'file')}</span><span class="ec-label"></span><span class="ec-state"></span>`;
            entry.querySelector('.ec-label').textContent = kind === 'image' ? text('Image', 'Image') : text('Fichier', 'File');
            if (label && label !== entry.querySelector('.ec-label').textContent) entry.title = label;
        }
        menu.prepend(heading(text('Ajouter', 'Add')));

        // Work mode: the four modes of the hidden selector, as radio rows.
        menu.append(rule(), heading(text('Mode de travail', 'Work mode')));
        const modeRows = [];
        for (const source of view.querySelectorAll('.mode-dropdown .mode-item')) {
            const iconHtml = source.querySelector('.mode-item-icon')?.outerHTML || '';
            const row = item(menu, source.querySelector('.mode-item-title')?.textContent || source.dataset.perm, iconHtml, () => source.click(), 'ec-mode');
            row.dataset.perm = source.dataset.perm;
            row.setAttribute('role', 'menuitemradio');
            row.title = source.querySelector('.mode-item-desc')?.textContent || '';
            modeRows.push([row, source]);
            menu.append(row);
        }

        // Tools: PC control, voice dictation, and the team for Agents.
        menu.append(rule(), heading(text('Outils', 'Tools')));
        const computer = view.querySelector('.computer-control-btn');
        const computerRow = computer && item(menu, text('Contrôle du PC', 'PC control'), svg('computer'), () => computer.click(), 'ec-toggle');
        if (computerRow) { computerRow.setAttribute('role', 'menuitemcheckbox'); menu.append(computerRow); }
        const voice = view.querySelector('.voice-btn');
        if (voice && voice.style.display !== 'none') menu.append(item(menu, text('Dictée vocale', 'Voice dictation'), svg('mic'), () => voice.click()));
        const team = byId('wb-team');
        const teamTrigger = view.querySelector('.wb-team-trigger');
        let teamRow = null;
        if (team && teamTrigger) {
            teamRow = item(menu, text('Équipe', 'Team'), svg('team'), () => {
                team.showPopover?.();
                // The trigger is hidden: open the team panel above "+".
                requestAnimationFrame(() => requestAnimationFrame(() => {
                    const box = plus.getBoundingClientRect();
                    const width = Math.min(team.offsetWidth, innerWidth - 20);
                    team.style.left = Math.max(10, Math.min(box.left, innerWidth - width - 10)) + 'px';
                    team.style.top = Math.max(10, box.top - Math.min(team.offsetHeight, box.top - 18) - 8) + 'px';
                    team.style.maxHeight = Math.max(120, box.top - 18) + 'px';
                }));
            });
            menu.append(teamRow);
        }

        function sync() {
            for (const [row, source] of modeRows) {
                const active = source.classList.contains('active');
                row.classList.toggle('is-checked', active);
                row.setAttribute('aria-checked', String(active));
                row.querySelector('.ec-state').innerHTML = active ? svg('check') : '';
            }
            if (computerRow) {
                const on = computer.getAttribute('aria-pressed') === 'true';
                computerRow.classList.toggle('is-checked', on);
                computerRow.setAttribute('aria-checked', String(on));
                computerRow.querySelector('.ec-state').textContent = on ? text('Activé', 'On') : '';
            }
            if (teamRow) teamRow.querySelector('.ec-state').textContent = (teamTrigger.textContent.split('·')[1] || '').trim();
            // The "+" shows a dot while PC control is on, the one state that
            // matters for safety and is no longer visible in the bar.
            plus.classList.toggle('ec-has-state', computer?.getAttribute('aria-pressed') === 'true');
        }
        plus.addEventListener('click', sync);
        const observe = node => node && new MutationObserver(sync).observe(node, { attributes: true, subtree: true, childList: true, characterData: true });
        observe(view.querySelector('.mode-dropdown'));
        observe(computer);
        observe(teamTrigger);
        sync();
    }

    function moveBranch() {
        // One branch control, at the left of the editor status bar.
        const statusbar = byId('editor-statusbar');
        const branch = byId('view-chat')?.querySelector('.wb-branch');
        if (statusbar && branch) { branch.classList.add('ec-status-branch'); statusbar.prepend(branch); }
    }

    function moveHeaderActions() {
        // Antigravity keeps one header line: history and new chat go there,
        // the separate "conversation title / project" row disappears.
        const header = document.querySelector('#ai-panel .ai-panel-header');
        const context = document.querySelector('.ws-editor-context');
        if (!header || !context) return;
        const actions = document.createElement('div');
        actions.className = 'ec-header-actions';
        for (const control of context.querySelectorAll('button')) actions.append(control);
        const clear = byId('clear-terminal');
        if (clear) actions.append(clear);
        header.append(actions);
        context.hidden = true;
    }

    function projectLabel() {
        // Project name above the composer, as Antigravity does.
        const label = document.createElement('div');
        label.className = 'ec-project';
        const area = byId('view-chat')?.querySelector('.chat-input-area');
        if (!area) return;
        area.before(label);
        const refresh = () => {
            const root = state.projectRoot;
            label.textContent = root ? root.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '';
            label.title = root || '';
            label.hidden = !root;
        };
        new MutationObserver(refresh).observe(byId('project-name'), { childList: true, characterData: true, subtree: true });
        refresh();
    }

    function start() {
        enhance('view-chat', 'chat');
        enhance('view-agents', 'agents');
        moveBranch();
        moveHeaderActions();
        projectLabel();
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
})();
