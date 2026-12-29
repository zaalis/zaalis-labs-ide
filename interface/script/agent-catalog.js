// Agent team: providers and models follow the same catalogue as Chat, and the
// team is a list of MEMBERS. A member is one card; several members may use the
// same provider (e.g. two Claude with different models). The first card of each
// provider comes from the catalogue, the others are added by the user.
(() => {
    const STORE_KEY = 'zaalis-agent-team';
    const MAX_MEMBERS = 12;
    const list = () => document.getElementById('agents-list');
    const en = () => state.language === 'en';
    const members = () => [...list().querySelectorAll('.agent-card')];
    const visibleMembers = () => members().filter(card => card.dataset.removed !== '1');
    const memberKey = card => card.dataset.member || card.dataset.agent;
    let restoring = false;
    let pendingRestore = null; // saved extras whose provider is not available yet

    function enhance(card) {
        for (const kind of ['role', 'model']) {
            const select = card.querySelector(`.agent-${kind}-select`);
            select.id ||= `agent-${kind}-${memberKey(card).replace(/[^a-z0-9_-]/gi, '-')}`;
            if (!document.getElementById(`custom-select-${select.id}`)) createCustomSelect(select.id, { dropDown: true, viewport: true });
        }
        const check = card.querySelector('.agent-check');
        check.setAttribute('aria-label', (en() ? 'Activate ' : 'Activer ') + card.querySelector('.agent-name').textContent);
        if (!card.querySelector('.agent-remove')) {
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'agent-remove';
            remove.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
            remove.addEventListener('click', () => removeMember(card));
            card.append(remove);
        }
        const remove = card.querySelector('.agent-remove');
        const label = (en() ? 'Remove ' : 'Retirer ') + card.querySelector('.agent-name').textContent;
        remove.title = label; remove.setAttribute('aria-label', label);
        updateSummary(card);
    }

    // "Role · model" under the name, so two members of one provider are told apart
    // without opening their settings.
    function selectedText(select) {
        const option = select && select.selectedOptions && select.selectedOptions[0];
        return option ? option.textContent.trim() : '';
    }
    function updateSummary(card) {
        let sub = card.querySelector('.agent-sub');
        if (!sub) {
            sub = document.createElement('span');
            sub.className = 'agent-sub';
            card.querySelector('.agent-name').after(sub);
        }
        const role = selectedText(card.querySelector('.agent-role-select'));
        const model = selectedText(card.querySelector('.agent-model-select'));
        sub.textContent = [role, model].filter(Boolean).join(' · ');
    }

    function newCard(provider, label) {
        const card = list().querySelector('.agent-card').cloneNode(true);
        card.querySelectorAll('.custom-select-container').forEach(n => n.remove());
        card.querySelectorAll('.agent-remove, .agent-sub').forEach(n => n.remove());
        card.querySelector('.ui-agent-details')?.removeAttribute('open');
        for (const key of ['member', 'extra', 'removed', 'catalogAgent', 'wantModel', 'seen']) delete card.dataset[key];
        card.classList.remove('working');
        card.dataset.agent = provider;
        card.querySelector('.agent-check').checked = false;
        const name = card.querySelector('.agent-name');
        name.textContent = label;
        name.dataset.monogram = label.trim().slice(0, 1);
        const badge = card.querySelector('.agent-badge');
        badge.textContent = en() ? 'Idle' : 'Inactif';
        badge.className = 'agent-badge idle';
        card.querySelectorAll('input,select').forEach(n => { n.dataset.agent = provider; n.removeAttribute('id'); });
        card.querySelector('.agent-role-select').value = 'developer';
        return card;
    }

    function syncModels(card) {
        const provider = card.dataset.agent;
        const models = card.querySelector('.agent-model-select');
        const wanted = card.dataset.wantModel || models.value;
        const entries = submodelsFor(provider);
        if (JSON.stringify([...models.options].map(o => o.value)) !== JSON.stringify(entries.length ? entries : [''])) {
            setAgentModelOptions(models, entries, s => submodelLabelFor(provider, s), en() ? 'No model available' : 'Aucun modèle disponible');
        }
        if (entries.includes(wanted)) { models.value = wanted; delete card.dataset.wantModel; }
        models.dataset.allowCustom = provider.startsWith('compat:') && !['compat:chatgpt', 'compat:claude-code', 'compat:antigravity'].includes(provider) ? '1' : '';
        enhance(card);
    }

    function save() {
        if (restoring) return;
        try {
            localStorage.setItem(STORE_KEY, JSON.stringify({
                v: 1,
                members: members().map(card => ({
                    id: card.dataset.member || null, agent: card.dataset.agent,
                    role: card.querySelector('.agent-role-select').value,
                    model: card.dataset.wantModel || card.querySelector('.agent-model-select').value,
                    enabled: card.querySelector('.agent-check').checked,
                    removed: card.dataset.removed === '1',
                })),
            }));
        } catch { /* storage unavailable or damaged: defaults apply */ }
    }

    // Adds a member (a new card). Returns it, or null when the team is full.
    function addMember(provider, { model, role, id, enabled = true, quiet } = {}) {
        if (members().length >= MAX_MEMBERS) return null;
        const option = [...document.getElementById('ai-model').options].find(o => o.value === provider && !o.dataset.action);
        if (!option) return null;
        const card = newCard(provider, labelOf(option).replace(/\s*\([^)]*\)\s*$/, '').trim() || labelOf(option));
        card.dataset.member = id || `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
        card.dataset.extra = '1';
        if (model) card.dataset.wantModel = model;
        list().append(card);
        syncModels(card);
        if (role && [...card.querySelector('.agent-role-select').options].some(o => o.value === role)) card.querySelector('.agent-role-select').value = role;
        card.querySelector('.agent-check').checked = enabled;
        updateSummary(card);
        if (!quiet) { save(); window.dispatchEvent(new Event('zaalis-team-changed')); }
        return card;
    }

    function removeMember(card) {
        if (card.dataset.extra) {
            card.querySelectorAll('select').forEach(s => s._customSelectCleanup?.());
            card.remove();
        } else {
            // A catalogue card goes back to the bench: hidden and off.
            card.dataset.removed = '1';
            card.querySelector('.agent-check').checked = false;
        }
        save();
        window.dispatchEvent(new Event('zaalis-team-changed'));
    }

    // Brings a benched catalogue member back (or adds a new one if none is left).
    function enableProvider(provider) {
        const bench = members().find(card => card.dataset.agent === provider && card.dataset.removed === '1');
        if (!bench) return null;
        delete bench.dataset.removed;
        bench.querySelector('.agent-check').checked = true;
        save();
        return bench;
    }

    // The saved team is read once. Catalogue cards take their saved state the
    // first time they are seen (compatible providers may arrive late); saved
    // extras are re-created as soon as their provider exists.
    let savedTeam;
    function readSaved() {
        if (savedTeam !== undefined) return savedTeam;
        savedTeam = null;
        try {
            const data = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
            if (data && Array.isArray(data.members)) {
                savedTeam = data.members.filter(item => item && typeof item.agent === 'string');
                pendingRestore = savedTeam.filter(item => item.id);
            }
        } catch { /* storage unavailable or damaged: defaults apply */ }
        return savedTeam;
    }
    function initCatalogCard(card) {
        card.dataset.seen = '1';
        const saved = readSaved();
        const item = saved && saved.find(entry => !entry.id && entry.agent === card.dataset.agent);
        if (item) {
            if (item.removed) card.dataset.removed = '1'; else delete card.dataset.removed;
            card.querySelector('.agent-check').checked = !!item.enabled && !item.removed;
            if (item.role && [...card.querySelector('.agent-role-select').options].some(o => o.value === item.role)) card.querySelector('.agent-role-select').value = item.role;
            if (item.model) card.dataset.wantModel = item.model;
        } else if (!card.querySelector('.agent-check').checked) {
            card.dataset.removed = '1';
        }
    }

    function restoreExtras() {
        if (!pendingRestore || !pendingRestore.length) return;
        restoring = true;
        try {
            pendingRestore = pendingRestore.filter(item => {
                if (members().some(card => card.dataset.member === item.id)) return false;
                const card = addMember(item.agent, { model: item.model, role: item.role, id: item.id, enabled: !!item.enabled, quiet: true });
                return !card && members().length < MAX_MEMBERS; // keep waiting for the provider
            });
        } finally { restoring = false; }
    }

    // The state shown in the model list (« · vérification… ») is not a name.
    const labelOf = option => option.textContent.split(' · ')[0].trim();

    window.refreshAgentCatalog = () => {
        readSaved();
        const providers = [...document.getElementById('ai-model').options].filter(o => !o.dataset.action && o.value);
        const ids = new Set(providers.map(o => o.value));
        // Cards of a provider that no longer exists disappear (catalogue and extras).
        members().forEach(card => {
            if ((card.dataset.catalogAgent || card.dataset.extra) && !ids.has(card.dataset.agent)) {
                card.querySelectorAll('select').forEach(s => s._customSelectCleanup?.());
                card.remove();
            }
        });
        for (const provider of providers) {
            let card = members().find(c => c.dataset.agent === provider.value && !c.dataset.extra);
            if (!card) {
                card = newCard(provider.value, labelOf(provider));
                card.dataset.catalogAgent = '1';
                card.querySelector('.agent-check').checked = leadAgentModel() === provider.value;
                list().append(card);
            }
        }
        members().forEach(card => { if (!card.dataset.extra && !card.dataset.seen) initCatalogCard(card); });
        for (const card of members()) {
            syncModels(card);
            // Asked again whenever the list is missing: a subscription that was
            // still being checked at launch has none yet, and its members could
            // not be used. fetchCompatModels itself limits repeated requests.
            if (card.dataset.agent.startsWith('compat:') && card.dataset.removed !== '1' && !submodelsFor(card.dataset.agent).length) fetchCompatModels(card.dataset.agent.slice(7));
        }
        restoreExtras();
        updateLanguage();
        window.dispatchEvent(new Event('zaalis-team-changed'));
    };

    window.ZaalisTeam = { add: addMember, remove: removeMember, enable: enableProvider, members, visibleMembers, max: MAX_MEMBERS, updateSummary, save,
        hasSavedTeam: () => !!readSaved()?.length };

    document.addEventListener('zaalis-language-changed', () => {
        document.querySelectorAll('.agent-card').forEach(enhance);
    });
    document.addEventListener('change', event => {
        const card = event.target.closest && event.target.closest('.agent-card');
        if (!card) return;
        if (event.target.matches('.agent-model-select')) {
            // A model still waiting for its catalogue to load keeps priority over
            // the placeholder a select shows meanwhile (see syncModels).
            if (card.dataset.wantModel && event.target.value) delete card.dataset.wantModel;
            if (event.target.dataset.agent.startsWith('compat:')) {
                rememberCompatModel(event.target.dataset.agent, event.target.value);
                saveState();
            }
        }
        updateSummary(card);
        save();
        window.dispatchEvent(new Event('zaalis-team-changed'));
    });
    list().addEventListener('scroll', closeAllCustomSelects, { passive: true });
    window.addEventListener('resize', closeAllCustomSelects);
})();
