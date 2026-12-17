// Claude subscription (beta channel): one card in Settings › Subscriptions.
// It uses the official Claude Code program installed on this PC: signing in
// happens in the browser on Anthropic's page, and Zaalis never sees the login.
(() => {
    'use strict';
    const en = () => state.language === 'en';
    const t = (fr, english) => (en() ? english : fr);
    let flow = null;          // sign-in in progress: { id, timer }
    let job = null;           // install or update in progress: { id, action, timer, log }
    let busy = false;
    let lastError = '';

    function apply(providers) {
        if (!Array.isArray(providers)) return;
        window.compatProviders = providers;
        renderCompatModelOptions();
        renderCompatKeyFields();
    }
    async function call(method, url, body) {
        const response = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw Object.assign(new Error(data.error || t('Action impossible.', 'Action failed.')), { code: data.code });
        return data;
    }
    function rerender() {
        renderCompatKeyFields();
    }
    async function refresh() {
        busy = true; lastError = ''; rerender();
        try { apply((await call('GET', '/api/claude-code/status?refresh=1')).providers); }
        catch (error) { lastError = error.message; }
        busy = false; rerender();
    }
    function stopFlow(cancel) {
        if (!flow) return;
        clearTimeout(flow.timer);
        if (cancel) call('DELETE', '/api/claude-code/login').catch(() => {});
        flow = null;
    }
    async function poll() {
        if (!flow) return;
        const current = flow;
        try {
            const data = await call('GET', `/api/claude-code/login?id=${encodeURIComponent(current.id)}`);
            if (flow !== current) return;
            if ((data.url && data.url !== current.url) || data.opened !== current.opened) { current.url = data.url || current.url; current.opened = data.opened; rerender(); }
            if (data.state === 'connected') {
                stopFlow(false);
                apply(data.providers);
                window.showToast?.('Claude', t('Abonnement connecté : choisissez un modèle Claude dans la liste.', 'Subscription connected: pick a Claude model in the list.'));
                return;
            }
            if (data.state === 'error' || data.state === 'none' || data.state === 'cancelled') {
                stopFlow(false);
                lastError = data.error || t('La connexion n’a pas abouti.', 'Sign-in did not complete.');
                rerender();
                return;
            }
        } catch (error) { /* the server is busy: try again */ }
        if (flow === current) current.timer = setTimeout(poll, 1500);
    }
    async function connect() {
        if (flow || busy) return;
        busy = true; lastError = ''; rerender();
        try {
            const data = await call('POST', '/api/claude-code/login');
            flow = { id: data.id, url: data.url || '', opened: '', timer: setTimeout(poll, 1500) };
        } catch (error) { lastError = error.message; }
        busy = false; rerender();
    }
    function stopJob(cancel) {
        if (!job) return;
        clearTimeout(job.timer);
        if (cancel) call('DELETE', '/api/claude-code/install').catch(() => {});
        job = null;
    }
    async function pollJob() {
        if (!job) return;
        const current = job;
        try {
            const data = await call('GET', `/api/claude-code/install?id=${encodeURIComponent(current.id)}`);
            if (job !== current) return;
            if (data.state === 'done') {
                const action = current.action;
                stopJob(false);
                apply(data.providers);
                window.showToast?.('Claude Code', action === 'update' ? t('Claude Code est à jour.', 'Claude Code is up to date.') : t('Claude Code est installé : connectez-vous pour terminer.', 'Claude Code is installed: sign in to finish.'));
                return;
            }
            if (data.state !== 'running') {
                stopJob(false);
                if (data.state === 'error') lastError = data.error || t('L’opération a échoué.', 'The operation failed.');
                rerender();
                return;
            }
            if (data.log !== current.log) { current.log = data.log; rerender(); }
        } catch (error) { /* the server is busy: try again */ }
        if (job === current) current.timer = setTimeout(pollJob, 1500);
    }
    async function startJob(action) {
        if (job || busy) return;
        busy = true; lastError = ''; rerender();
        try {
            const data = await call('POST', '/api/claude-code/install', { action });
            job = { id: data.id, action, log: '', timer: setTimeout(pollJob, 1500) };
        } catch (error) { lastError = error.message; }
        busy = false; rerender();
    }
    async function setEnabled(enabled) {
        try { apply((await call('PUT', '/api/claude-code/enabled', { enabled })).providers); }
        catch (error) { lastError = error.message; rerender(); }
    }
    async function openUrl(url, external) {
        try { const response = await fetch(`/api/browser-open?${external ? 'external=1&' : ''}url=${encodeURIComponent(url)}`); if (!response.ok) throw new Error(); }
        catch { window.open(url, '_blank', 'noopener,noreferrer'); }
    }
    async function sendCode(input) {
        const code = input.value.trim();
        if (!code || !flow) return;
        try { await call('POST', '/api/claude-code/login/code', { id: flow.id, code }); input.value = ''; lastError = ''; }
        catch (error) { lastError = error.message; }
        rerender();
    }
    async function chooseBrowser(browser) {
        try { apply((await call('PUT', '/api/claude-code/login-browser', { browser })).providers); }
        catch (error) { lastError = error.message; rerender(); }
    }

    function button(label, className, onClick, disabled) {
        const element = document.createElement('button');
        element.type = 'button'; element.className = `btn ${className}`; element.textContent = label;
        element.disabled = !!disabled;
        element.addEventListener('click', onClick);
        return element;
    }
    function paragraph(text, className) {
        const element = document.createElement('p');
        if (className) element.className = className;
        element.textContent = text;
        return element;
    }

    const planName = (plan) => ({ pro: 'Pro', max: 'Max', team: 'Team', enterprise: 'Enterprise', free: 'Free' }[String(plan || '').toLowerCase()] || (plan ? String(plan) : ''));
    const clock = (time) => new Date(time).toLocaleTimeString(en() ? 'en-GB' : 'fr-FR', { hour: '2-digit', minute: '2-digit' });

    function row(provider) {
        const info = provider.claudeCode || {};
        const card = document.createElement('div');
        card.className = 'chatgpt-sub account-sub-card claude-code-card';
        card.dataset.compatProvider = provider.id;
        card.dataset.search = `${provider.label} claude anthropic abonnement subscription beta`.toLowerCase();

        const head = document.createElement('div');
        head.className = 'settings-status-row';
        const title = document.createElement('strong');
        title.className = 'account-sub-label';
        title.textContent = t('Claude (abonnement)', 'Claude (subscription)');
        const badge = document.createElement('span');
        badge.className = 'beta-badge'; badge.textContent = t('Bêta', 'Beta');
        title.appendChild(badge);
        const stateLabel = document.createElement('strong');
        stateLabel.className = 'account-sub-status';
        let text;
        if (job) text = job.action === 'update' ? t('Mise à jour en cours…', 'Updating…') : t('Installation en cours…', 'Installing…');
        else if (flow) text = t('Connexion en cours…', 'Signing in…');
        else if (!info.installed) text = t('Claude Code absent', 'Claude Code missing');
        else if (!info.loggedIn) text = t('Non connecté', 'Not connected');
        else if (info.reason === 'api_billing') text = t('Compte API (pas un abonnement)', 'API account (not a subscription)');
        else if (!info.enabled) text = t('Désactivé', 'Disabled');
        else text = info.plan ? t(`Abonnement Claude ${planName(info.plan)}`, `Claude ${planName(info.plan)} subscription`) : t('Abonnement Claude connecté', 'Claude subscription connected');
        stateLabel.textContent = text;
        stateLabel.classList.toggle('connected', !flow && !!info.ready && !!info.enabled);
        head.append(title, stateLabel);
        card.appendChild(head);

        card.appendChild(paragraph(t(
            'Utilise votre abonnement Claude (Pro/Max) par le programme officiel Claude Code installé sur ce PC, jamais une clé API : une requête qui passerait par l’API est refusée. Zaalis ne voit jamais vos identifiants. Les outils de l’agent restent ceux de Zaalis.',
            'Uses your Claude subscription (Pro/Max) through the official Claude Code program installed on this PC, never an API key: a request that would go through the API is refused. Zaalis never sees your credentials. The agent keeps using Zaalis’s own tools.'), 'account-sub-note'));

        const actions = document.createElement('div');
        actions.className = 'chatgpt-sub-actions';
        if (job) {
            card.appendChild(paragraph(t('Cela peut prendre quelques minutes. Windows peut demander une autorisation.', 'This can take a few minutes. Windows may ask for permission.'), 'chatgpt-sub-wait'));
            if (job.log) card.appendChild(paragraph(job.log, 'account-sub-note'));
            actions.appendChild(button(t('Annuler', 'Cancel'), 'btn-ghost', () => { stopJob(true); rerender(); }));
        } else if (flow) {
            const where = flow.opened === 'ide' ? t('dans le navigateur de l’IDE', 'in the IDE browser') : flow.opened === 'system' ? t('dans le navigateur Windows', 'in the Windows browser') : t('dans votre navigateur', 'in your browser');
            card.appendChild(paragraph(t(`La page Claude s’ouvre ${where} : connectez-vous (Google possible), puis revenez ici. La suite est automatique.`, `The Claude page opens ${where}: sign in (Google works), then come back here. The rest is automatic.`), 'chatgpt-sub-wait'));
            if (flow.url) {
                if (info.ideBrowser) actions.appendChild(button(t('Ouvrir dans le navigateur de l’IDE', 'Open in the IDE browser'), flow.opened === 'ide' ? 'btn-ghost' : 'btn-primary', () => openUrl(flow.url, false)));
                actions.appendChild(button(t('Ouvrir dans le navigateur Windows', 'Open in the Windows browser'), 'btn-ghost', () => openUrl(flow.url, true)));
                const manual = document.createElement('details');
                manual.className = 'cc-manual';
                const summary = document.createElement('summary');
                summary.textContent = t('Un code s’affiche à l’écran ?', 'A code is shown on screen?');
                const field = Object.assign(document.createElement('input'), { type: 'text', spellcheck: false, autocomplete: 'off', placeholder: t('Collez le code ici', 'Paste the code here') });
                field.setAttribute('aria-label', t('Code de connexion', 'Sign-in code'));
                field.addEventListener('keydown', (event) => { if (event.key === 'Enter') sendCode(field); });
                manual.append(summary, field, button(t('Valider', 'Submit'), 'btn-ghost', () => sendCode(field)));
                card.appendChild(manual);
            }
            actions.appendChild(button(t('Annuler', 'Cancel'), 'btn-ghost', () => { stopFlow(true); rerender(); }));
        } else if (!info.installed) {
            const command = document.createElement('code');
            command.className = 'cc-command';
            command.textContent = info.installHint || 'winget install Anthropic.ClaudeCode';
            card.appendChild(paragraph(t('Installez Claude Code (commande à lancer dans un terminal), puis vérifiez à nouveau :', 'Install Claude Code (run in a terminal), then check again:')));
            card.appendChild(command);
            if (info.canAutoInstall) actions.appendChild(button(t('Installer Claude Code', 'Install Claude Code'), 'btn-primary', () => startJob('install'), busy));
            actions.append(
                button(t('Copier la commande', 'Copy command'), 'btn-ghost', async () => { try { await navigator.clipboard.writeText(command.textContent); } catch {} }),
                button(t('Vérifier à nouveau', 'Check again'), info.canAutoInstall ? 'btn-ghost' : 'btn-primary', refresh, busy));
        } else if (!info.loggedIn || info.reason === 'api_billing') {
            if (info.reason === 'api_billing') card.appendChild(paragraph(t('Claude Code est connecté avec la facturation API (Console). Reconnectez-vous avec votre abonnement Claude.', 'Claude Code is signed in with API billing (Console). Sign in again with your Claude subscription.'), 'chatgpt-sub-error'));
            actions.appendChild(button(info.reason === 'api_billing' ? t('Se reconnecter', 'Sign in again') : t('Se connecter avec Claude', 'Sign in with Claude'), 'btn-primary', connect, busy));
            if (info.ideBrowser) {
                const choice = document.createElement('select');
                choice.className = 'cc-browser-choice';
                choice.setAttribute('aria-label', t('Navigateur pour la connexion', 'Browser for sign-in'));
                for (const [value, label] of [['ide', t('Dans le navigateur de l’IDE', 'In the IDE browser')], ['system', t('Dans le navigateur Windows', 'In the Windows browser')]]) {
                    const option = Object.assign(document.createElement('option'), { value, textContent: label, selected: info.loginBrowser === value });
                    choice.appendChild(option);
                }
                choice.addEventListener('change', () => chooseBrowser(choice.value));
                actions.appendChild(choice);
            }
            actions.appendChild(button(t('Vérifier à nouveau', 'Check again'), 'btn-ghost', refresh, busy));
        } else {
            // Which billing is really used: the subscription, or an API key.
            const used = info.lastUse && info.lastUse.billing;
            const billing = document.createElement('p');
            billing.className = used === 'api' ? 'chatgpt-sub-error' : 'cc-billing';
            billing.textContent = used === 'api'
                ? t('La dernière requête passait par une clé API (facturée à l’usage) : elle a été refusée.', 'The last request went through an API key (pay per use): it was refused.')
                : t(`Facturation : votre abonnement Claude${info.plan ? ` ${planName(info.plan)}` : ''} (pas l’API).`, `Billing: your Claude${info.plan ? ` ${planName(info.plan)}` : ''} subscription (not the API).`)
                    + (used === 'subscription' ? t(` Confirmé à la dernière requête (${clock(info.lastUse.at)}).`, ` Confirmed on the last request (${clock(info.lastUse.at)}).`) : t(' Sera confirmé à la première requête.', ' Will be confirmed on the first request.'));
            card.appendChild(billing);
            const detail = [info.account, info.version && `Claude Code ${info.version}`].filter(Boolean).join(' · ');
            if (detail) card.appendChild(paragraph(detail, 'account-sub-note'));
            actions.appendChild(info.enabled
                ? button(t('Désactiver', 'Turn off'), 'btn-ghost', () => setEnabled(false))
                : button(t('Activer', 'Turn on'), 'btn-primary', () => setEnabled(true)));
            actions.appendChild(button(t('Vérifier à nouveau', 'Check again'), 'btn-ghost', refresh, busy));
        }
        if (!job && info.installed && info.updateAvailable) {
            card.appendChild(paragraph(t(`Mise à jour disponible : ${info.version} → ${info.latest}.`, `Update available: ${info.version} → ${info.latest}.`), 'account-sub-note'));
            actions.appendChild(button(t('Mettre à jour', 'Update'), 'btn-ghost', () => startJob('update'), busy || !!flow));
        }
        card.appendChild(actions);
        if (lastError) {
            const error = paragraph(lastError, 'chatgpt-sub-error');
            error.setAttribute('role', 'alert');
            card.appendChild(error);
        }
        return card;
    }

    window.ZaalisClaudeCode = { row, refresh };
})();
