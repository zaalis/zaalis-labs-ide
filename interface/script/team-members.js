/* Team panel: "+ Add a member" opens a two-step picker (provider, then model).
 * The same provider can be added as many times as wanted, each time with its
 * own model and role (up to the team limit). */
(() => {
    'use strict';
    const { node, text } = window.ZaalisUI;
    const team = document.getElementById('wb-team');
    const api = window.ZaalisTeam;
    if (!team || !api) return;
    const header = team.querySelector('.agents-header');
    const providerOptions = () => [...document.getElementById('ai-model').options].filter(o => o.value && !o.dataset.action);
    const clean = label => String(label || '').replace(/\s*\([^)]*\)\s*$/, '').trim() || label;

    const add = node('button', 'team-add');
    add.type = 'button';
    add.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
    const addLabel = node('span', '', text('Ajouter un membre', 'Add a member'));
    add.append(addLabel);
    add.setAttribute('aria-expanded', 'false');
    header.append(add);

    const picker = node('div', 'team-picker');
    picker.hidden = true;
    header.after(picker);

    // The panel opens above its trigger: when the picker changes its height the
    // bottom edge stays put and the top moves, so nothing slips off screen.
    let anchorBottom = null;
    const reanchor = () => {
        if (anchorBottom === null) return;
        requestAnimationFrame(() => {
            const room = Math.max(160, anchorBottom - 10);
            team.style.maxHeight = room + 'px';
            team.style.top = Math.max(10, anchorBottom - Math.min(team.offsetHeight, room)) + 'px';
        });
    };
    function close() {
        reanchor();
        picker.hidden = true;
        picker.replaceChildren();
        add.setAttribute('aria-expanded', 'false');
    }
    function rowButton(label, hint, onClick) {
        const row = node('button', 'team-pick-row');
        row.type = 'button';
        row.append(node('span', 'team-pick-name', label));
        if (hint) row.append(node('span', 'team-pick-hint', hint));
        row.addEventListener('click', onClick);
        return row;
    }
    function chosen(provider, model) {
        const card = api.add(provider, { model, role: 'developer' });
        if (!card) {
            if (typeof showToast === 'function') showToast(text('Équipe complète', 'Team is full'), text(`Une équipe compte au plus ${api.max} membres.`, `A team has at most ${api.max} members.`));
            return;
        }
        close();
        // Open the new member's settings so the role and model can be adjusted at once.
        setTimeout(() => {
            card.querySelector('.ui-agent-details')?.setAttribute('open', '');
            card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }, 30);
    }

    function showProviders() {
        picker.replaceChildren(node('p', 'team-pick-title', text('Choisir un fournisseur', 'Choose a provider')));
        reanchor();
        const groups = new Map();
        for (const option of providerOptions()) {
            const group = option.parentElement.label || '';
            if (!groups.has(group)) groups.set(group, []);
            groups.get(group).push(option);
        }
        for (const [group, options] of groups) {
            if (group) picker.append(node('p', 'team-pick-group', group));
            for (const option of options) {
                const count = api.members().filter(card => card.dataset.agent === option.value && card.dataset.removed !== '1').length;
                picker.append(rowButton(clean(option.textContent), count ? `${count} ${text('dans l’équipe', 'on the team')}` : '', () => showModels(option.value, clean(option.textContent))));
            }
        }
    }

    function showModels(provider, label) {
        if (provider.startsWith('compat:') && typeof fetchCompatModels === 'function') fetchCompatModels(provider.slice(7));
        picker.replaceChildren();
        const head = node('div', 'team-pick-head');
        const back = node('button', 'team-pick-back', '‹ ' + label);
        back.type = 'button';
        back.addEventListener('click', showProviders);
        head.append(back);
        const search = node('input', 'team-pick-search');
        search.type = 'search';
        search.placeholder = text('Rechercher ou saisir un modèle…', 'Search or type a model…');
        search.setAttribute('aria-label', search.placeholder);
        const results = node('div', 'team-pick-list');
        picker.append(head, search, results);
        reanchor();
        const render = () => {
            const query = search.value.trim().toLowerCase();
            const models = (typeof submodelsFor === 'function' ? submodelsFor(provider) : []).filter(Boolean);
            const labelOf = id => (typeof submodelLabelFor === 'function' ? submodelLabelFor(provider, id) : id) || id;
            const shown = models.filter(id => !query || id.toLowerCase().includes(query) || String(labelOf(id)).toLowerCase().includes(query));
            results.replaceChildren(...shown.map(id => rowButton(labelOf(id), id !== labelOf(id) ? id : '', () => chosen(provider, id))));
            // Compatible gateways accept any model id the user types.
            if (query && provider.startsWith('compat:') && !models.includes(search.value.trim())) {
                results.append(rowButton(text(`Utiliser « ${search.value.trim()} »`, `Use "${search.value.trim()}"`), '', () => chosen(provider, search.value.trim())));
            }
            if (!results.childElementCount) results.append(node('p', 'team-pick-empty', models.length ? text('Aucun résultat.', 'No result.') : text('Aucun modèle disponible pour ce fournisseur.', 'No model available for this provider.')));
        };
        search.addEventListener('input', render);
        render();
        // Compatible catalogues load asynchronously: refresh the list when they arrive.
        let ticks = 0;
        const timer = setInterval(() => { if (picker.hidden || ++ticks > 8) return clearInterval(timer); if (document.activeElement !== search || !search.value) render(); }, 800);
        search.focus();
    }

    add.addEventListener('click', () => {
        if (!picker.hidden) { close(); return; }
        if (api.members().filter(card => card.dataset.removed !== '1').length >= api.max) {
            if (typeof showToast === 'function') showToast(text('Équipe complète', 'Team is full'), text(`Une équipe compte au plus ${api.max} membres.`, `A team has at most ${api.max} members.`));
            return;
        }
        if (anchorBottom === null) anchorBottom = team.getBoundingClientRect().bottom;
        picker.hidden = false;
        add.setAttribute('aria-expanded', 'true');
        showProviders();
    });
    team.addEventListener('toggle', () => { if (!team.matches(':popover-open')) { close(); anchorBottom = null; } });
    team.addEventListener('keydown', event => { if (event.key === 'Escape' && !picker.hidden) { event.stopPropagation(); close(); add.focus(); } });
    window.addEventListener('zaalis-team-changed', () => {
        const full = api.members().filter(card => card.dataset.removed !== '1').length >= api.max;
        add.classList.toggle('is-full', full);
    });
})();
