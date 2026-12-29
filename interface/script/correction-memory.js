/* The IDE memory: errors solved anywhere (whole IDE) and corrections of the open project. */
(() => {
    'use strict';
    const L = (fr, en) => (state.language === 'en' ? en : fr);
    let dialog = null, scope = 'global', offset = 0, focusId = '';

    const node = (tag, props = {}, ...children) => {
        const element = Object.assign(document.createElement(tag), props);
        element.append(...children.filter(child => child !== null && child !== undefined && child !== ''));
        return element;
    };
    const button = (text, action, kind = 'btn-ghost') => node('button', { type: 'button', className: `btn ${kind}`, textContent: text, onclick: action });
    const root = () => (scope === 'project' ? state.projectRoot || '' : '');
    const locale = () => (state.language === 'en' ? 'en-GB' : 'fr-FR');

    async function api(body, query = '') {
        const response = await fetch(body ? '/api/memory' : `/api/memory?root=${encodeURIComponent(root())}${query}`, body ? {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, root: root() })
        } : undefined);
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || L('Mémoire indisponible.', 'Memory unavailable.'));
        return data;
    }

    function effort(record) {
        const parts = [];
        if (record.attempts) parts.push(L(`${record.attempts} essais avant la solution`, `${record.attempts} attempts before the fix`));
        if (record.minutes) parts.push(`${record.minutes} min`);
        if (record.occurrences > 1) parts.push(L(`rencontrée ${record.occurrences} fois`, `met ${record.occurrences} times`));
        return parts.join(' · ');
    }
    function section(label, text) {
        return text ? node('div', { className: 'memory-section' }, node('strong', { textContent: label }), node('pre', { textContent: text })) : null;
    }
    function card(record, reload) {
        const lesson = record.kind === 'lesson';
        const badge = node('span', { className: `memory-badge ${record.status}`, textContent: record.status === 'verified' ? L('Vérifié', 'Verified') : record.status === 'note' ? L('Note', 'Note') : L('Tentative', 'Attempt') });
        const title = node('span', { className: 'memory-title', textContent: String(record.problem || L('Correction', 'Correction')).split('\n')[0] });
        const where = [lesson ? L('Tout l’IDE', 'Whole IDE') : '', (record.projects?.length ? record.projects.join(', ') : lesson && record.project === 'IDE' ? '' : record.project), new Date(record.updatedAt).toLocaleDateString(locale())].filter(Boolean).join(' · ');
        const element = node('details', { className: 'memory-card' }, node('summary', {}, badge, title, node('small', { textContent: where })));
        element.dataset.memoryId = record.id;
        const body = node('div', { className: 'memory-card-body' },
            effort(record) ? node('p', { className: 'memory-effort', textContent: effort(record) }) : null,
            section(L('Erreur', 'Error'), record.problem),
            section(L('Cause', 'Cause'), record.cause),
            section(L('Solution', 'Fix'), record.summary),
            section(L('Fichiers', 'Files'), (record.files || []).join('\n')),
            section(L('Vérification', 'Check'), (record.checks || []).map(check => `${check.passed ? '✓' : '✗'} ${check.command}`).join('\n')));
        if (lesson || record.sameProject || scope === 'global') {
            const actions = node('div', { className: 'memory-actions' });
            actions.append(button(L('Modifier', 'Edit'), () => {
                const cause = node('textarea', { value: record.cause || '' }), summary = node('textarea', { value: record.summary || '' });
                cause.setAttribute('aria-label', L('Cause', 'Cause')); summary.setAttribute('aria-label', L('Solution', 'Fix'));
                const shared = node('input', { type: 'checkbox', checked: !!record.shared });
                const form = node('form', { className: 'memory-form' }, node('label', {}, L('Cause', 'Cause')), cause, node('label', {}, L('Solution', 'Fix')), summary,
                    lesson ? null : node('label', { className: 'memory-check' }, shared, L('Partager cette fiche entre mes projets', 'Share this record between my projects')),
                    node('div', { className: 'memory-actions' }, node('button', { type: 'submit', className: 'btn btn-primary', textContent: L('Enregistrer', 'Save') }), button(L('Annuler', 'Cancel'), () => reload())));
                form.onsubmit = event => { event.preventDefault(); reload(() => api({ action: 'save', id: record.id, cause: cause.value, summary: summary.value, shared: shared.checked })); };
                body.replaceChildren(form); cause.focus();
            }));
            const remove = button(L('Supprimer', 'Delete'), () => {
                if (remove.dataset.sure) { reload(() => api({ action: 'delete', id: record.id })); return; }
                remove.dataset.sure = '1'; remove.textContent = L('Confirmer la suppression', 'Confirm deletion'); remove.classList.add('btn-danger');
            });
            actions.append(remove);
            body.append(actions);
        }
        element.append(body);
        if (record.id === focusId) { element.open = true; setTimeout(() => element.scrollIntoView({ block: 'center' }), 60); }
        return element;
    }

    function build() {
        if (!dialog) {
            dialog = node('dialog', { className: 'correction-memory-dialog' });
            dialog.setAttribute('aria-labelledby', 'memory-dialog-title');
            dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
            document.body.append(dialog);
        }
        const status = node('p', { className: 'memory-status' }); status.setAttribute('role', 'status');
        const search = node('input', { type: 'search', placeholder: L('Rechercher un message d’erreur, une solution…', 'Search an error message, a fix…') });
        search.setAttribute('aria-label', L('Rechercher dans la mémoire', 'Search memory'));
        const tabs = node('div', { className: 'memory-tabs' }), controls = node('div', { className: 'memory-controls' }), records = node('div', { className: 'memory-records' });
        const close = button('×', () => dialog.close(), 'modal-close'); close.setAttribute('aria-label', L('Fermer', 'Close'));
        dialog.replaceChildren(
            node('header', {}, node('h2', { id: 'memory-dialog-title', textContent: L('Mémoire des erreurs et corrections', 'Memory of errors and fixes') }), close),
            node('p', { className: 'memory-intro', textContent: L('Quand l’IA vient à bout d’une erreur qui lui a demandé plusieurs essais, elle l’enregistre ici d’elle-même : cause, solution, fichiers et vérification. Tous vos projets, chats et agents la retrouvent ensuite. Tout reste sur ce PC.',
                'When the AI gets past an error that took it several attempts, it records it here by itself: cause, fix, files and check. All your projects, chats and agents then find it again. Everything stays on this PC.') }),
            tabs, controls, search, records, status);

        const reload = async (before) => {
            status.textContent = '';
            try { if (before) await before(); await render(); } catch (error) { status.textContent = error.message; }
        };
        const toggle = (label, checked, save) => {
            const check = node('input', { type: 'checkbox', checked: !!checked });
            check.addEventListener('change', () => reload(() => save(check.checked)));
            return node('label', { className: 'memory-check' }, check, node('span', { textContent: label }));
        };
        async function render() {
            const data = await api(null, `&q=${encodeURIComponent(search.value)}&offset=${offset}`);
            tabs.replaceChildren(...[['global', L('Tout l’IDE', 'Whole IDE')], ['project', state.projectRoot ? L('Projet : ', 'Project: ') + state.projectRoot.split(/[\\/]/).pop() : L('Projet ouvert', 'Open project')]].map(([value, label]) => {
                const tab = button(label, () => { scope = value; offset = 0; reload(); }, scope === value ? 'btn-primary' : 'btn-ghost');
                tab.setAttribute('aria-pressed', String(scope === value));
                tab.disabled = value === 'project' && !state.projectRoot;
                return tab;
            }));
            controls.replaceChildren(...(scope === 'global' ? [
                toggle(L('Mémoire automatique des erreurs', 'Automatic error memory'), data.settings.global.enabled, value => api({ action: 'settings', scope: 'global', settings: { enabled: value } })),
                toggle(L('M’avertir quand une erreur est enregistrée', 'Tell me when an error is recorded'), data.settings.global.notify, value => api({ action: 'settings', scope: 'global', settings: { notify: value } })),
            ] : [
                toggle(L('Mémoire activée pour ce projet', 'Memory enabled for this project'), data.settings.enabled, value => api({ action: 'settings', settings: { enabled: value } })),
                toggle(L('Consulter aussi les fiches partagées des autres projets', 'Also use records shared by other projects'), data.settings.crossProject, value => api({ action: 'settings', settings: { crossProject: value } })),
            ]));
            const add = button(L('Ajouter une note', 'Add a note'), () => {
                const problem = node('input', { required: true, placeholder: L('Erreur ou problème', 'Error or problem') }), summary = node('textarea', { required: true, placeholder: L('Cause et solution', 'Cause and fix') });
                problem.setAttribute('aria-label', problem.placeholder); summary.setAttribute('aria-label', summary.placeholder);
                const form = node('form', { className: 'memory-form' }, problem, summary, node('div', { className: 'memory-actions' },
                    node('button', { type: 'submit', className: 'btn btn-primary', textContent: L('Enregistrer', 'Save') }), button(L('Annuler', 'Cancel'), () => form.remove())));
                form.onsubmit = event => { event.preventDefault(); reload(() => api({ action: 'save', problem: problem.value, summary: summary.value })); };
                records.prepend(form); problem.focus();
            });
            records.replaceChildren(node('div', { className: 'memory-count' },
                node('span', { textContent: L(`${data.total} fiche${data.total > 1 ? 's' : ''}, dont ${data.lessons} erreur${data.lessons > 1 ? 's' : ''} résolue${data.lessons > 1 ? 's' : ''}`, `${data.total} record${data.total === 1 ? '' : 's'}, including ${data.lessons} solved error${data.lessons === 1 ? '' : 's'}`) }), add));
            if (!data.records.length) records.append(node('div', { className: 'memory-empty' }, node('strong', { textContent: search.value ? L('Aucun résultat', 'No result') : L('Rien pour le moment', 'Nothing yet') }),
                node('p', { textContent: search.value ? L('Essayez avec un autre mot du message d’erreur.', 'Try another word of the error message.') : L('Les erreurs longues à résoudre apparaîtront ici toutes seules.', 'Errors that take long to solve will show up here on their own.') })));
            for (const record of data.records) records.append(card(record, reload));
            focusId = '';
            const pages = node('footer', {});
            if (offset) pages.append(button(L('Précédent', 'Previous'), () => { offset = Math.max(0, offset - 50); reload(); }));
            if (offset + 50 < data.total) pages.append(button(L('Suivant', 'Next'), () => { offset += 50; reload(); }));
            if (pages.childElementCount) records.append(pages);
        }
        let typing = null;
        search.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => { offset = 0; reload(); }, 250); });
        reload();
    }

    window.openCorrectionMemory = (options = {}) => {
        scope = options.scope === 'project' && state.projectRoot ? 'project' : 'global';
        focusId = String(options.id || ''); offset = 0;
        build();
        if (!dialog.open) dialog.showModal();
    };
    document.addEventListener('zaalis-language-changed', () => { if (dialog?.open) build(); });

    // The notice under an answer is plain markup kept with the conversation: one
    // listener serves them all, restored ones included.
    document.addEventListener('click', event => {
        const link = event.target.closest?.('[data-memory-open]');
        if (link) window.openCorrectionMemory({ id: link.dataset.memoryOpen });
    });

    // Called at the end of a turn. Returns the notice to show under the answer.
    window.ZaalisMemoryNotice = (saved, warning) => {
        if (warning) showToast(L('Mémoire non enregistrée', 'Memory not saved'), String(warning), { icon: '!' });
        if (!saved || saved.kind !== 'lesson' || saved.notify === false) return null;
        const detail = saved.attempts ? L(` (${saved.attempts} essais${saved.minutes ? `, ${saved.minutes} min` : ''})`, ` (${saved.attempts} attempts${saved.minutes ? `, ${saved.minutes} min` : ''})`) : '';
        const text = saved.occurrences > 1 ? L('Erreur déjà connue, fiche mise à jour', 'Known error, record updated') : L('Erreur résolue ajoutée à la mémoire de l’IDE', 'Solved error added to the IDE memory');
        showToast(text, saved.title || '', { icon: '✓', duration: 7000 });
        const open = node('button', { type: 'button', className: 'tl-memory-open', textContent: L('Voir la fiche', 'View record') });
        open.dataset.memoryOpen = saved.id;
        return node('div', { className: 'tl-memory' }, node('span', {}, node('strong', { textContent: text + detail }), node('small', { textContent: saved.title || '' })), open);
    };
})();
