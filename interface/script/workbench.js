(() => {
    'use strict';
    const { node, text } = window.ZaalisUI;
    const workspace = window.ZaalisWorkspace;
    const desktop = !document.body.classList.contains('mobile-mode');
    const button = (label, className) => {
        const control = node('button', className, label);
        control.type = 'button';
        return control;
    };
    const place = (trigger, panel) => {
        const { left, top, bottom } = trigger.getBoundingClientRect();
        const width = Math.min(panel.offsetWidth, innerWidth - 20);
        panel.style.left = Math.max(10, Math.min(left, innerWidth - width - 10)) + 'px';
        panel.style.top = Math.max(10, top > innerHeight - bottom
            ? top - Math.min(panel.offsetHeight, top - 18) - 8 : bottom + 8) + 'px';
        panel.style.maxHeight = Math.max(74, Math.max(top, innerHeight - bottom) - 18) + 'px';
    };
    const controls = [];
    const branchChanges = typeof BroadcastChannel === 'function' ? new BroadcastChannel('zaalis-workspace-branches') : null;
    async function reloadCheckout() {
        for (const [path, file] of Object.entries(state.openFiles)) if (!file.unsaved) closeFile(path);
        state.lastContextRoot = null;
        await loadFileTree();
        workspace.refresh();
    }
    let snapshot = {}, requestedRoot, sequence = 0, changing = false;
    function title() {
        if (!state.projectRoot) return text('Sans projet', 'No project');
        if (snapshot.root !== state.projectRoot) return text('Branche Git', 'Git branch');
        if (!snapshot.repo) return text('Hors Git', 'No Git repository');
        return snapshot.branch || (snapshot.commit ? 'HEAD · ' + snapshot.commit : 'HEAD');
    }
    function refreshLabels() {
        for (const { trigger } of controls) {
            trigger.lastElementChild.textContent = title();
            trigger.title = title();
        }
    }
    async function readBranches(force = false) {
        const root = state.projectRoot;
        if (!force && root === requestedRoot) return;
        requestedRoot = root;
        const id = ++sequence;
        if (!root) { snapshot = {}; refreshLabels(); return; }
        try {
            const response = await fetch('/api/workspace-branches?' + new URLSearchParams({ root }));
            if (!response.ok) throw new Error();
            const data = await response.json();
            if (id === sequence && root === state.projectRoot) snapshot = { ...data, root };
        } catch {
            if (id === sequence) snapshot = { root, unavailable: true };
        }
        refreshLabels();
    }
    async function changeBranch(action, branch, panel, errorLabel) {
        const root = state.projectRoot;
        if (!root || changing) return;
        if (chatAbort || (typeof agentTaskRunning !== 'undefined' && agentTaskRunning)) {
            errorLabel.textContent = text('Attendez la fin de la tâche en cours.', 'Wait for the current task to finish.');
            return;
        }
        if (Object.values(state.openFiles).some(file => file.unsaved)) {
            errorLabel.textContent = text('Enregistrez les fichiers ouverts avant de continuer.', 'Save open files before continuing.');
            return;
        }
        changing = true;
        const buttons = [...panel.querySelectorAll('button')].filter(control => !control.disabled);
        buttons.forEach(control => { control.disabled = true; });
        errorLabel.textContent = '';
        try {
            const response = await fetch('/api/workspace-branches', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ root, action, branch })
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'HTTP ' + response.status);
            if (root === state.projectRoot) {
                if (data.root) {
                    await openProject(data.root, true);
                } else {
                    branchChanges?.postMessage({ root });
                    await reloadCheckout();
                }
            }
            if (panel.matches(':popover-open')) panel.hidePopover();
            await readBranches(true);
        } catch (error) {
            errorLabel.textContent = error.message;
        } finally {
            changing = false;
            buttons.forEach(control => { control.disabled = false; });
        }
    }
    function addBranchControl(view) {
        const trigger = button('', 'wb-branch');
        trigger.setAttribute('aria-label', text('Branche Git', 'Git branch'));
        trigger.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="6" r="2"/><path d="M6 7v10m12-9c0 7-12 4-12 8"/></svg>';
        trigger.append(node('span', '', title()));
        const panel = node('div', 'wb-popover wb-branch-menu');
        panel.id = 'wb-branches-' + view.id;
        panel.popover = 'auto';
        trigger.setAttribute('popovertarget', panel.id);
        document.body.append(panel);
        view.querySelector('.chat-input-bottom-left').append(trigger);
        controls.push({ trigger, panel });
        panel.addEventListener('toggle', async () => {
            if (!panel.matches(':popover-open')) return;
            panel.replaceChildren(node('p', 'wb-menu-heading', text('Lecture du projet…', 'Reading project…')));
            place(trigger, panel);
            await readBranches(true);
            if (!panel.matches(':popover-open')) return;
            const root = state.projectRoot;
            panel.replaceChildren(node('h3', 'wb-menu-heading', root?.split(/[\\/]/).filter(Boolean).pop() || text('Sans projet', 'No project')));
            if (!root) {
                const open = button(text('Ouvrir un dossier…', 'Open a folder…'), 'wb-menu-row');
                open.onclick = () => { panel.hidePopover(); document.getElementById('open-project-btn').click(); };
                panel.append(open);
            } else if (!snapshot.repo) {
                const message = snapshot.unavailable ? text('Git est indisponible.', 'Git is unavailable.') : text('Ce dossier ne contient pas de dépôt Git.', 'This folder has no Git repository.');
                panel.append(node('p', 'wb-menu-note', message));
            } else {
                const error = node('p', 'wb-error'); error.setAttribute('role', 'status');
                for (const name of snapshot.branches) {
                    const row = button(name, 'wb-menu-row');
                    if (name === snapshot.branch) row.setAttribute('aria-current', 'true');
                    row.onclick = () => changeBranch('switch', name, panel, error);
                    panel.append(row);
                }
                const worktree = button(text('Créer un worktree', 'Create a worktree'), 'wb-menu-row wb-worktree');
                worktree.append(node('small', '', text('Ouvre une copie de travail indépendante', 'Opens a separate working copy')));
                worktree.disabled = !snapshot.commit;
                worktree.onclick = () => changeBranch('worktree', null, panel, error);
                panel.append(worktree, error);
            }
            place(trigger, panel);
        });
    }
    if (desktop) {
        addBranchControl(document.getElementById('view-chat'));
        addBranchControl(document.getElementById('view-agents'));
        new MutationObserver(() => readBranches()).observe(document.getElementById('project-name'), { childList: true });
        addEventListener('focus', () => readBranches(true));
        readBranches();
        if (branchChanges) branchChanges.onmessage = async ({ data }) => {
            if (!state.projectRoot || normalizeProjectPath(data?.root) !== normalizeProjectPath(state.projectRoot)) return;
            if (Object.values(state.openFiles).some(file => file.unsaved)) {
                showToast(text('Branche changée dans l’autre fenêtre', 'Branch changed in the other window'),
                    text('Vérifiez vos brouillons avant de les enregistrer sur la nouvelle branche.', 'Review your drafts before saving them on the new branch.'));
            }
            await reloadCheckout();
            await readBranches(true);
        };
    }

    const view = document.getElementById('view-agents');
    const team = node('div', 'wb-popover wb-team');
    team.popover = 'auto';
    team.id = 'wb-team';
    team.setAttribute('aria-label', text('Configurer l’équipe', 'Configure team'));
    const header = view.querySelector('.agents-header');
    const list = document.getElementById('agents-list');
    document.getElementById('agents-collapse').hidden = true;
    team.append(header, list);
    // Keep the existing team controls within the Agents view for styles and bindings.
    view.append(team);
    const configure = button('', 'wb-team-trigger');
    const updateTeam = () => {
        const count = list.querySelectorAll('.agent-check:checked').length;
        configure.textContent = text('Équipe', 'Team') + ' · ' + count;
    };
    configure.setAttribute('popovertarget', team.id);
    const colony = button(text('Fourmilière', 'Ant colony'), 'wb-colony-trigger');
    colony.onclick = () => workspace.setPanel('agents');
    view.querySelector('.chat-input-bottom-right').prepend(configure);
    view.querySelector('.chat-input-bottom-left').append(colony);
    list.addEventListener('change', updateTeam);
    window.addEventListener('zaalis-team-changed', updateTeam);
    window.addEventListener('zaalis:ready', () => setTimeout(updateTeam));
    team.addEventListener('toggle', () => { if (team.matches(':popover-open')) place(configure, team); });
    updateTeam();
})();
