// MCP directory (well-known servers + the official MCP registry) and the OAuth
// sign-in of remote servers. Works on the personal MCP list of main.js.
(() => {
    const en = () => state.language === 'en';
    const t = (fr, english) => en() ? english : fr;
    const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
    async function api(url, options) {
        const response = await fetch(url, options);
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        return data;
    }
    const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    // The list must be saved before signing in: the tokens are kept with it.
    async function persist() {
        await saveSensitiveSettings('mcp');
    }

    async function connect(server) {
        const card = () => document.querySelector(`.mcp-server-card[data-mcp-index="${personalMcpServers.indexOf(server)}"]`);
        const show = (stateName, text) => { server.test = { state: stateName, text }; const current = card(); if (current) mcpShowTest(current, server.test); };
        if (!server.endpoint) { show('error', t('Indiquez d’abord l’URL du serveur.', 'Enter the server URL first.')); return false; }
        try {
            show('running', t('Enregistrement puis ouverture de la page de connexion…', 'Saving, then opening the sign-in page…'));
            await persist();
            const flow = await api('/api/mcp/oauth/start', json('POST', { id: server.id }));
            show('running', flow.opened
                ? t('Terminez la connexion dans votre navigateur…', 'Finish signing in in your browser…')
                : t('Ouvrez ce lien pour vous connecter : ', 'Open this link to sign in: ') + flow.url);
            if (!flow.opened) window.open(flow.url, '_blank', 'noopener');
            const deadline = Date.now() + 5 * 60_000;
            while (Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 1500));
                const status = await api('/api/mcp/oauth/status?state=' + encodeURIComponent(flow.state));
                if (status.state === 'connected') {
                    const data = await api('/api/mcp');
                    const tests = new Map(personalMcpServers.map(item => [item.id, item.test]));
                    personalMcpServers = (data.servers || []).map(item => ({ ...newPersonalMcp(item), test: tests.get(item.id) || null }));
                    renderPersonalMcpServers();
                    const fresh = personalMcpServers.find(item => item.id === server.id);
                    const freshCard = fresh && document.querySelector(`.mcp-server-card[data-mcp-index="${personalMcpServers.indexOf(fresh)}"]`);
                    if (fresh && freshCard) await testPersonalMcp(fresh, freshCard);
                    toast(t(`${server.name} est connecté.`, `${server.name} is connected.`));
                    return true;
                }
                if (status.state === 'error') { show('error', status.error); return false; }
                if (status.state === 'unknown') break;
            }
            show('error', t('Connexion non terminée (délai dépassé). Relancez « Se connecter ».', 'Sign-in not finished (timed out). Click “Sign in” again.'));
        } catch (error) { show('error', error.message); }
        return false;
    }

    async function disconnect(server) {
        try {
            const data = await api('/api/mcp/oauth/' + encodeURIComponent(server.id), { method: 'DELETE' });
            personalMcpServers = (data.servers || []).map(item => newPersonalMcp(item));
            renderPersonalMcpServers();
        } catch (error) { toast(error.message, { icon: '!' }); }
    }

    // ---- Directory modal ----------------------------------------------------
    let modal = null, searchTimer = 0, searchId = 0;
    function authLabel(entry) {
        return entry.auth === 'oauth' ? t('Connexion OAuth', 'OAuth sign-in')
            : entry.auth === 'token' ? t('Jeton requis', 'Token required')
            : entry.auth === 'env' ? t('Clé à renseigner', 'Key required')
            : entry.auth === 'oauth-or-none' ? t('Distant', 'Remote')
            : t('Sans compte', 'No account');
    }
    function row(entry) {
        const added = personalMcpServers.some(server => (entry.endpoint && server.endpoint === entry.endpoint) || (entry.command && server.command === entry.command && JSON.stringify(server.args) === JSON.stringify(entry.args)));
        const target = entry.transport === 'http' ? entry.endpoint : [entry.command, ...(entry.args || [])].join(' ');
        return `<article class="mcp-dir-item" data-key="${esc(entry.id)}">
            <div class="mcp-dir-copy"><strong>${esc(entry.name)}</strong><span class="mcp-dir-badges"><span>${esc(entry.category || '')}</span><span>${esc(authLabel(entry))}</span>${entry.requires ? `<span>${esc(t('Nécessite ', 'Needs ') + entry.requires)}</span>` : ''}</span>
            <p>${esc(entry.description || '')}</p><code>${esc(target)}</code></div>
            <button class="btn ${added ? 'btn-ghost' : 'btn-primary'} mcp-dir-add" type="button" ${added ? 'disabled' : ''}>${added ? t('Ajouté', 'Added') : t('Ajouter', 'Add')}</button>
        </article>`;
    }
    function render(data) {
        const body = modal.querySelector('.mcp-dir-results');
        const all = [...(data.curated || []), ...(data.registry || [])];
        body.innerHTML = (data.curated?.length ? `<h4>${esc(t('Sélection', 'Featured'))}</h4>` + data.curated.map(row).join('') : '')
            + (data.registry?.length ? `<h4>${esc(t('Registre officiel MCP', 'Official MCP registry'))}</h4>` + data.registry.map(row).join('') : '')
            + (data.error ? `<p class="form-hint">${esc(data.error)}</p>` : '')
            + (!all.length && !data.error ? `<p class="form-hint">${esc(t('Aucun serveur trouvé.', 'No server found.'))}</p>` : '');
        body.querySelectorAll('.mcp-dir-item').forEach((item, index) => {
            item.querySelector('.mcp-dir-add').addEventListener('click', event => add(all[index], event.currentTarget));
        });
    }
    async function search(query) {
        const id = ++searchId;
        modal.querySelector('.mcp-dir-results').setAttribute('aria-busy', 'true');
        try {
            const data = await api('/api/mcp/directory?q=' + encodeURIComponent(query || ''));
            if (id === searchId) render(data);
        } catch (error) { if (id === searchId) render({ error: error.message }); }
        finally { if (id === searchId) modal.querySelector('.mcp-dir-results').setAttribute('aria-busy', 'false'); }
    }
    async function add(entry, button) {
        button.disabled = true;
        const seed = entry.transport === 'http'
            ? { name: entry.name, transport: 'http', endpoint: entry.endpoint }
            : { name: entry.name, transport: 'stdio', command: entry.command, args: entry.args || [], env: entry.env || {} };
        const server = newPersonalMcp({ ...seed, id: mcpUniqueId(entry.id || entry.name) });
        personalMcpServers.push(server);
        renderPersonalMcpServers();
        try {
            await persist();
            button.textContent = t('Ajouté', 'Added');
            button.classList.replace('btn-primary', 'btn-ghost');
            const saved = personalMcpServers.find(item => item.id === server.id) || server;
            if (entry.auth === 'oauth') { close(); await connect(saved); }
            else if (entry.auth === 'token' || entry.auth === 'env') { close(); toast(t(`${entry.name} ajouté : renseignez ${entry.auth === 'token' ? 'son jeton' : 'ses variables'} puis enregistrez.`, `${entry.name} added: fill in its ${entry.auth === 'token' ? 'token' : 'variables'}, then save.`)); }
            else {
                const card = document.querySelector(`.mcp-server-card[data-mcp-index="${personalMcpServers.indexOf(saved)}"]`);
                if (card) testPersonalMcp(saved, card);
                toast(t(`${entry.name} ajouté.`, `${entry.name} added.`));
            }
        } catch (error) {
            personalMcpServers = personalMcpServers.filter(item => item !== server);
            renderPersonalMcpServers();
            button.disabled = false;
            toast(error.message, { icon: '!' });
        }
    }
    function close() { if (modal) modal.classList.remove('active'); }
    function openDirectory(query = '') {
        if (!modal) {
            modal = document.createElement('div');
            modal.className = 'mcp-dir-modal';
            modal.innerHTML = `<div class="mcp-dir-dialog" role="dialog" aria-modal="true" aria-label="${esc(t('Annuaire MCP', 'MCP directory'))}">
                <header><h3>${esc(t('Annuaire MCP', 'MCP directory'))}</h3><button class="btn btn-ghost mcp-dir-close" type="button" aria-label="${esc(t('Fermer', 'Close'))}">×</button></header>
                <input type="search" class="compat-filter mcp-dir-search" placeholder="${esc(t('Rechercher un serveur (notion, postgres, figma…)', 'Search a server (notion, postgres, figma…)'))}">
                <div class="mcp-dir-results" aria-live="polite"></div></div>`;
            document.body.append(modal);
            modal.addEventListener('click', event => { if (event.target === modal) close(); });
            modal.querySelector('.mcp-dir-close').addEventListener('click', close);
            modal.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
            modal.querySelector('.mcp-dir-search').addEventListener('input', event => {
                clearTimeout(searchTimer);
                searchTimer = setTimeout(() => search(event.target.value.trim()), 300);
            });
        }
        modal.classList.add('active');
        const input = modal.querySelector('.mcp-dir-search');
        input.value = query;
        input.focus();
        search(query);
    }
    document.getElementById('mcp-directory-btn')?.addEventListener('click', () => openDirectory());
    window.ZaalisMcp = { connect, disconnect, openDirectory };
})();
