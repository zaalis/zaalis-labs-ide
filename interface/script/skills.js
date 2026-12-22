// Skills share the existing settings surface and chat runtime.
(() => {
    const $id = id => document.getElementById(id);
    const en = () => state.language === 'en';
    const t = (fr, english) => en() ? english : fr;
    const rootQuery = () => state.projectRoot ? '?root=' + encodeURIComponent(state.projectRoot) : '';
    let skills = [], loading = false, requestId = 0;
    const status = (text, error = false) => {
        const el = $id('skills-status'); if (!el) return;
        el.textContent = text; el.classList.toggle('error', error);
    };
    async function api(url, options) {
        const answer = await fetch(url, options);
        const body = await answer.json();
        if (!answer.ok) throw Error(body.error || `HTTP ${answer.status}`);
        return body;
    }
    function element(tag, cls, text) { const el = document.createElement(tag); if (cls) el.className = cls; if (text !== undefined) el.textContent = text; return el; }
    function render() {
        const list = $id('skills-list'); if (!list) return;
        list.replaceChildren();
        const query = ($id('skills-filter')?.value || '').toLocaleLowerCase();
        const visible = skills.filter(s => `${s.name} ${s.description}`.toLocaleLowerCase().includes(query));
        if (!visible.length) list.append(element('p', 'form-hint', t('Aucune compétence correspondante.', 'No matching skills.')));
        for (const skill of visible) {
            const row = element('article', 'skill-row');
            const head = element('div', 'skill-row-head');
            const label = element('label', 'skill-toggle');
            const toggle = document.createElement('input'); toggle.type = 'checkbox'; toggle.checked = skill.enabled;
            toggle.setAttribute('aria-label', t('Activer ', 'Enable ') + skill.name);
            label.append(toggle, element('span', 'skill-name', skill.name));
            const scope = skill.scope === 'builtin' ? t('Intégrée', 'Built in') : skill.scope === 'external' ? (skill.location || t('Externe', 'External'))
                : skill.scope === 'project' ? t('Projet', 'Project') + (skill.location && skill.location !== '.zaalis/skills' ? ` · ${skill.location}` : '')
                : skill.origin === 'installed' ? t('Installée', 'Installed')
                : skill.origin === 'agent' ? t('Proposée par l’IA', 'Proposed by AI') : skill.origin === 'draft' ? t('Brouillon automatique', 'Automatic draft') : t('Personnelle', 'Personal');
            head.append(label, element('span', 'skill-scope' + (skill.scope === 'user' && skill.origin !== 'user' ? ' skill-scope-ai' : ''), scope));
            row.append(head, element('p', 'form-hint', skill.description));
            if (skill.source) { const source = element('p', 'form-hint skill-source', t('Source : ', 'Source: ') + skill.source); row.append(source); }
            const details = document.createElement('details'); details.append(element('summary', '', t('Voir les instructions', 'View instructions')), element('pre', 'skill-instructions', skill.instructions));
            row.append(details);
            const use = element('button', 'btn btn-ghost', t('Utiliser', 'Use')); use.type = 'button'; use.disabled = !skill.enabled;
            use.addEventListener('click', async () => {
                if (typeof chatAbort !== 'undefined' && chatAbort) { status(t('Attendez la fin de la réponse.', 'Wait for the current answer.'), true); return; }
                $id('close-modal')?.click();
                document.querySelector('[data-tab="chat"]')?.click();
                const input = $id('chat-input'); input.value = skill.name === 'revers' ? '/revers ' : `/skill ${skill.name} `; input.dispatchEvent(new Event('input')); input.focus();
            });
            row.append(use);
            if ((skill.scope === 'user' && skill.origin !== 'user') || (skill.scope === 'project' && skill.origin === 'installed' && skill.location === '.zaalis/skills')) {
                const remove = element('button', 'btn btn-ghost', t('Supprimer', 'Delete')); remove.type = 'button';
                remove.addEventListener('click', async () => {
                    remove.disabled = true;
                    try { await api('/api/skills/' + encodeURIComponent(skill.name) + rootQuery(), { method: 'DELETE' }); await refresh(); }
                    catch (e) { status(e.message, true); remove.disabled = false; }
                });
                row.append(remove);
            }
            toggle.addEventListener('change', async () => {
                toggle.disabled = true;
                try {
                    await api('/api/skills/' + encodeURIComponent(skill.name) + rootQuery(), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: toggle.checked }) });
                    skill.enabled = toggle.checked; use.disabled = !skill.enabled;
                    status(t('Activation enregistrée. Appliquée au prochain tour.', 'Saved. Applies on the next turn.'));
                } catch (e) { toggle.checked = skill.enabled; status(e.message, true); }
                finally { toggle.disabled = false; }
            });
            list.append(row);
        }
    }
    async function refresh() {
        const id = ++requestId; loading = true;
        $id('skills-list')?.setAttribute('aria-busy', 'true');
        status(t('Chargement…', 'Loading…'));
        try {
            const data = await api('/api/skills' + rootQuery());
            if (id !== requestId) return;
            skills = data.skills || []; render();
            status(data.warnings?.join(' · ') || t(`${skills.length} compétence${skills.length > 1 ? 's' : ''} · projet actif et bibliothèque personnelle`, `${skills.length} skill${skills.length === 1 ? '' : 's'} · active project and personal library`), !!data.warnings?.length);
        } catch (e) { if (id === requestId) status(e.message, true); }
        finally { if (id === requestId) { loading = false; $id('skills-list')?.setAttribute('aria-busy', 'false'); } }
    }
    async function access() {
        try {
            const data = await api('/api/openai/access');
            $id('cyber-program').value = data.program;
            $id('cyber-program')._customSelectRefresh?.();
            const last = data.lastRequest;
            $id('cyber-status').textContent = last ? `${last.model} · ${last.status} · ${t('programme retourné', 'returned program')} : ${last.applied || t('non communiqué', 'not reported')}` : t('Les droits seront vérifiés par OpenAI lors de la requête.', 'OpenAI verifies access when a request is made.');
        } catch (e) { $id('cyber-status').textContent = e.message; }
    }
    function open() {
        const trigger = $id('settings-btn'); trigger?.click();
        document.querySelector('[data-settings-section="skills"]')?.click();
        refresh();
    }
    async function options() {
        try {
            const value = await api('/api/skills-settings');
            if ($id('skills-auto-activate')) $id('skills-auto-activate').checked = !!value.autoActivateAgentSkills;
            if ($id('skills-drafts')) $id('skills-drafts').checked = value.draftAfterLongTasks !== false;
        } catch { /* unavailable: the previous state is kept */ }
    }
    for (const [id, key] of [['skills-auto-activate', 'autoActivateAgentSkills'], ['skills-drafts', 'draftAfterLongTasks']]) {
        $id(id)?.addEventListener('change', async event => {
            try { await api('/api/skills-settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [key]: event.target.checked }) }); status(t('Réglage enregistré.', 'Setting saved.')); }
            catch (e) { status(e.message, true); await options(); }
        });
    }
    document.querySelector('[data-settings-section="skills"]')?.addEventListener('click', options);
    $id('skills-filter')?.addEventListener('input', render);
    $id('skills-refresh')?.addEventListener('click', refresh);
    document.querySelector('[data-settings-section="skills"]')?.addEventListener('click', refresh);
    document.querySelector('[data-settings-section="api"]')?.addEventListener('click', access);
    $id('skills-import')?.addEventListener('change', async event => {
        const file = event.target.files?.[0]; if (!file) return;
        const button = $id('skills-import'); button.disabled = true;
        try {
            if (file.size > 262144 || !/\.md$/i.test(file.name)) throw Error(t('Choisissez un fichier Markdown de 256 Ko maximum.', 'Choose a Markdown file up to 256 KB.'));
            await api('/api/skills', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instructions: await file.text() }) });
            await refresh();
        } catch (e) { status(e.message, true); }
        finally { button.disabled = false; button.value = ''; }
    });
    $id('cyber-program')?.addEventListener('change', async event => {
        const select = event.target; select.disabled = true;
        try { await api('/api/openai/access', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ program: select.value }) }); await access(); }
        catch (e) { await access(); $id('cyber-status').textContent = e.message; }
        finally { select.disabled = false; }
    });
    // Install from GitHub, a link or a folder; the catalog fills the field.
    async function install(source, scope) {
        const button = $id('skills-install-btn');
        source = String(source || '').trim();
        if (!source) { status(t('Indiquez un dépôt GitHub, une URL ou un dossier.', 'Enter a GitHub repository, a URL or a folder.'), true); return null; }
        if (button) button.disabled = true;
        status(t('Installation en cours…', 'Installing…'));
        try {
            const query = state.projectRoot ? { root: state.projectRoot } : {};
            const data = await api('/api/skills/install', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source, scope: scope || $id('skills-install-scope')?.value || 'user', ...query }) });
            await refresh();
            const names = data.installed.map(item => `${item.name} (${item.files} ${t('fichiers', 'files')})`).join(', ');
            const failed = (data.failed || []).map(item => `${item.name} (${item.error})`).join(', ');
            status(t('Installée : ', 'Installed: ') + names + (failed ? t(' — non installée : ', ' — not installed: ') + failed : ''), !!failed);
            if ($id('skills-install-source')) $id('skills-install-source').value = '';
            return data.installed;
        } catch (e) { status(e.message, true); return null; }
        finally { if (button) button.disabled = false; }
    }
    function catalogCard(entry, installedNames) {
        const card = element('div', 'skills-catalog-card');
        const title = element('strong', '', entry.name);
        const desc = element('span', 'form-hint', entry.description || entry.source);
        const done = installedNames.has(entry.name);
        const button = element('button', 'btn btn-ghost', done ? t('Installée', 'Installed') : t('Installer', 'Install'));
        button.type = 'button'; button.disabled = done;
        button.addEventListener('click', async () => { button.disabled = true; const ok = await install(entry.source); button.textContent = ok ? t('Installée', 'Installed') : t('Installer', 'Install'); button.disabled = !!ok; });
        card.append(title, desc, button);
        return card;
    }
    let catalogLoaded = false;
    async function loadCatalog() {
        if (catalogLoaded) return;
        catalogLoaded = true;
        const box = $id('skills-catalog-featured'); if (!box) return;
        box.replaceChildren(element('p', 'form-hint', t('Chargement…', 'Loading…')));
        try {
            const data = await api('/api/skills/catalog');
            const names = new Set(skills.map(skill => skill.name));
            box.replaceChildren(...data.featured.map(entry => catalogCard(entry, names)));
            const repo = $id('skills-browse-repo');
            if (repo && data.repositories?.length) repo.placeholder = t('Parcourir un dépôt : ', 'Browse a repository: ') + data.repositories.map(item => item.repo).join(', ');
        } catch (e) { catalogLoaded = false; box.replaceChildren(element('p', 'form-hint', e.message)); }
    }
    async function browse() {
        const repo = ($id('skills-browse-repo')?.value || '').trim();
        const box = $id('skills-catalog-repo'); if (!box || !repo) return;
        box.replaceChildren(element('p', 'form-hint', t('Lecture du dépôt…', 'Reading the repository…')));
        try {
            const data = await api('/api/skills/catalog?repo=' + encodeURIComponent(repo));
            const names = new Set(skills.map(skill => skill.name));
            box.replaceChildren(...(data.skills.length ? data.skills.map(entry => catalogCard({ ...entry, description: entry.path || data.repository }, names)) : [element('p', 'form-hint', t('Aucune skill dans ce dépôt.', 'No skills in this repository.'))]));
        } catch (e) { box.replaceChildren(element('p', 'form-hint', e.message)); }
    }
    $id('skills-install-btn')?.addEventListener('click', () => install($id('skills-install-source')?.value));
    $id('skills-install-source')?.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); install(event.target.value); } });
    $id('skills-catalog')?.addEventListener('toggle', event => { if (event.target.open) loadCatalog(); });
    $id('skills-browse-btn')?.addEventListener('click', browse);
    $id('skills-browse-repo')?.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); browse(); } });
    document.addEventListener('zaalis-language-changed', () => { render(); access(); });
    window.ZaalisSkills = { open, refresh, access, options, install, get list() { return skills; }, get loading() { return loading; } };
})();
