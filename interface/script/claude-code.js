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
    let diag = null;          // last diagnostic: { running } or { steps, ms }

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
                window.showToast?.('Claude Code', action === 'update' ? (data.changed ? t(`Claude Code est passé à la version ${data.version}.`, `Claude Code was updated to version ${data.version}.`) : t(`Claude Code est déjà à jour (${data.version || '?'}).`, `Claude Code is already up to date (${data.version || '?'}).`)) : t('Claude Code est installé : connectez-vous pour terminer.', 'Claude Code is installed: sign in to finish.'));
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
    async function runDiagnostic() {
        if (diag && diag.running) return;
        diag = { running: true }; lastError = ''; rerender();
        try {
            const data = await call('POST', '/api/claude-code/diagnose');
            diag = { steps: data.steps || [], ok: !!data.ok, ms: data.ms || 0 };
            apply(data.providers);
        } catch (error) { diag = null; lastError = error.message; rerender(); }
    }
    async function saveFallback(next) {
        try { apply((await call('PUT', '/api/claude-code/fallback', next)).providers); }
        catch (error) { lastError = error.message; rerender(); }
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

    const LIMIT_NAMES = { five_hour: ['Session (5 h)', 'Session (5 h)'], seven_day: ['7 jours', '7 days'], seven_day_opus: ['7 jours · Opus', '7 days · Opus'], seven_day_sonnet: ['7 jours · Sonnet', '7 days · Sonnet'], overage: ['Usage supplémentaire', 'Extra usage'] };
    const limitName = (type) => { const names = LIMIT_NAMES[type]; return names ? names[en() ? 1 : 0] : String(type).replace(/_/g, ' '); };
    function untilReset(seconds) {
        const ms = seconds * 1000 - Date.now();
        if (!(ms > 0)) return '';
        const minutes = Math.round(ms / 60000), days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60);
        return days ? `${days} ${t('j', 'd')} ${hours} h` : hours ? `${hours} h ${String(minutes % 60).padStart(2, '0')}` : `${minutes} min`;
    }
    function quotaBlock(info) {
        const box = document.createElement('div');
        box.className = 'cc-quota';
        const limits = Array.isArray(info.quota) ? info.quota : [];
        if (!limits.length) { box.appendChild(paragraph(t('Quota : affiché après la première requête (ou lancez le diagnostic).', 'Quota: shown after the first request (or run the diagnostic).'), 'account-sub-note')); return box; }
        for (const limit of limits) {
            const share = limit.utilization == null ? null : Math.round(limit.utilization * 100);
            const level = /rejected|exceeded/i.test(limit.status) || (share != null && share >= 90) ? 'high' : (share != null && share >= 70) || limit.status !== 'allowed' || limit.overage ? 'mid' : 'low';
            const line = document.createElement('div');
            line.className = 'cc-quota-line';
            const label = document.createElement('span');
            label.textContent = limitName(limit.type);
            const bar = document.createElement('div');
            bar.className = `cc-bar ${level}`;
            bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100');
            if (share != null) bar.setAttribute('aria-valuenow', String(Math.min(share, 100)));
            const fill = document.createElement('i');
            fill.style.width = `${share == null ? 0 : Math.min(share, 100)}%`;
            bar.appendChild(fill);
            const reset = limit.resetsAt ? untilReset(limit.resetsAt) : '';
            const text = document.createElement('small');
            text.textContent = (share == null ? t('utilisation inconnue', 'usage unknown') : t(`${share} % utilisé`, `${share}% used`))
                + (reset ? t(` · remise à zéro dans ${reset}`, ` · resets in ${reset}`) : '')
                + (limit.overage ? t(' · usage supplémentaire en cours', ' · using extra usage') : '');
            line.append(label, bar, text);
            box.appendChild(line);
        }
        const when = Math.max(...limits.map((limit) => limit.at || 0));
        if (when) box.appendChild(paragraph(t(`Mesuré à la dernière requête (${clock(when)}).`, `Measured on the last request (${clock(when)}).`), 'account-sub-note'));
        return box;
    }
    // Shared with the Gemini card: `save` stores the setting, `name` is the subscription's name.
    function fallbackBlock(info, save = saveFallback, name = 'Claude') {
        const box = document.createElement('div');
        box.className = 'cc-fallback';
        const setting = info.fallback || { enabled: false, mode: 'auto', provider: '', model: '' };
        const toggle = document.createElement('label');
        toggle.className = 'cc-fallback-toggle';
        const check = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !!setting.enabled });
        check.addEventListener('change', () => save({ ...setting, enabled: check.checked }));
        toggle.append(check, document.createTextNode(' ' + t(`Si la limite ${name} est atteinte, continuer avec un autre modèle`, `If the ${name} limit is reached, continue with another model`)));
        box.appendChild(toggle);
        if (setting.enabled) {
            const choices = Array.isArray(info.fallbackChoices) ? info.fallbackChoices : [];
            const which = document.createElement('select');
            which.className = 'cc-fallback-select';
            which.setAttribute('aria-label', t('Modèle de remplacement', 'Replacement model'));
            which.appendChild(Object.assign(document.createElement('option'), { value: 'auto', textContent: t('Automatique (abonnement d’abord, sinon clé API)', 'Automatic (subscription first, then API key)'), selected: setting.mode !== 'custom' }));
            for (const choice of choices) which.appendChild(Object.assign(document.createElement('option'), { value: choice.id, textContent: choice.label, selected: setting.mode === 'custom' && setting.provider === choice.id }));
            which.addEventListener('change', () => save(which.value === 'auto' ? { enabled: true, mode: 'auto' } : { enabled: true, mode: 'custom', provider: which.value, model: '' }));
            box.appendChild(which);
            const picked = setting.mode === 'custom' ? choices.find((choice) => choice.id === setting.provider) : null;
            if (picked && picked.models.length > 1) {
                const model = document.createElement('select');
                model.className = 'cc-fallback-select';
                model.setAttribute('aria-label', t('Modèle', 'Model'));
                for (const name of picked.models) model.appendChild(Object.assign(document.createElement('option'), { value: name, textContent: name, selected: (setting.model || picked.models[0]) === name }));
                model.addEventListener('change', () => save({ enabled: true, mode: 'custom', provider: picked.id, model: model.value }));
                box.appendChild(model);
            }
            const target = info.fallbackTarget;
            box.appendChild(paragraph(target
                ? t(`Prochain modèle utilisé : ${target.label} · ${target.model} (${target.kind === 'subscription' ? 'abonnement' : 'clé API'}).`, `Next model used: ${target.label} · ${target.model} (${target.kind === 'subscription' ? 'subscription' : 'API key'}).`)
                : t('Aucun autre modèle n’est prêt : connectez un abonnement ou ajoutez une clé API.', 'No other model is ready: connect a subscription or add an API key.'), target ? 'account-sub-note' : 'chatgpt-sub-error'));
        } else {
            box.appendChild(paragraph(t(`Désactivé : ${name} s’arrête simplement quand sa limite est atteinte.`, `Off: ${name} simply stops when its limit is reached.`), 'account-sub-note'));
        }
        if (info.lastFallback) box.appendChild(paragraph(t(`Dernier basculement à ${clock(info.lastFallback.at)} vers ${info.lastFallback.label} (${info.lastFallback.model}).`, `Last switch at ${clock(info.lastFallback.at)} to ${info.lastFallback.label} (${info.lastFallback.model}).`), 'account-sub-note'));
        return box;
    }
    function diagnosticBlock() {
        const box = document.createElement('div');
        box.className = 'cc-diag';
        if (diag.running) { box.appendChild(paragraph(t('Diagnostic en cours… (une requête minuscule est envoyée)', 'Running the diagnostic… (one tiny request is sent)'), 'chatgpt-sub-wait')); return box; }
        const seconds = (ms) => (ms / 1000).toFixed(1);
        const TEXT = {
            program: (s) => s.state === 'ok' ? t(`Claude Code installé (version ${s.version || '?'})`, `Claude Code installed (version ${s.version || '?'})`) : t('Claude Code est introuvable sur ce PC', 'Claude Code was not found on this PC'),
            version: (s) => s.state === 'ok' ? t('Version à jour', 'Up to date') : t(`Version ancienne (${s.current} → ${s.latest})`, `Old version (${s.current} → ${s.latest})`),
            login: (s) => s.state === 'ok' ? t(`Connecté avec votre abonnement Claude${s.plan ? ` ${planName(s.plan)}` : ''}`, `Signed in with your Claude${s.plan ? ` ${planName(s.plan)}` : ''} subscription`)
                : s.reason === 'api_billing' ? t('Connecté en facturation API (pas un abonnement)', 'Signed in with API billing (not a subscription)') : t('Non connecté', 'Not signed in'),
            request: (s) => s.state === 'fail' ? t(`Requête de test refusée : ${s.message || s.code}`, `Test request refused: ${s.message || s.code}`)
                : s.state === 'warn' ? t('Requête envoyée mais réponse vide', 'Request sent but the answer was empty') : t(`Requête de test réussie en ${seconds(s.ms)} s (premier mot en ${seconds(s.firstMs)} s)`, `Test request succeeded in ${seconds(s.ms)} s (first word in ${seconds(s.firstMs)} s)`),
            billing: (s) => s.state === 'ok' ? t('Facturation confirmée : abonnement, aucune clé API', 'Billing confirmed: subscription, no API key') : s.state === 'fail' ? t('La requête passait par une clé API : refusée', 'The request went through an API key: refused') : t('Facturation non confirmée', 'Billing not confirmed'),
            quota: (s) => {
                const worst = Math.max(0, ...(s.limits || []).map((item) => item.utilization || 0));
                return s.state === 'skip' ? t('Quota non communiqué', 'Quota not reported') : s.state === 'fail' ? t('Limite atteinte', 'Limit reached')
                    : s.state === 'warn' ? t(`Quota presque atteint (${Math.round(worst * 100)} %)`, `Quota nearly reached (${Math.round(worst * 100)}%)`) : t(`Quota correct (${Math.round(worst * 100)} % utilisé)`, `Quota fine (${Math.round(worst * 100)}% used)`);
            },
        };
        const list = document.createElement('ul');
        list.className = 'cc-diag-list';
        for (const step of diag.steps) {
            const item = document.createElement('li');
            item.className = `cc-diag-${step.state}`;
            item.textContent = `${step.state === 'ok' ? '✓' : step.state === 'warn' ? '!' : step.state === 'fail' ? '✗' : '–'} ${(TEXT[step.id] || (() => step.id))(step)}`;
            list.appendChild(item);
        }
        box.appendChild(list);
        box.appendChild(paragraph(diag.ok ? t(`Tout fonctionne (${seconds(diag.ms)} s).`, `Everything works (${seconds(diag.ms)} s).`) : t('Un point est à corriger (voir ✗ ci-dessus).', 'One thing needs fixing (see ✗ above).'), diag.ok ? 'cc-billing' : 'chatgpt-sub-error'));
        return box;
    }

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
        else if (!info.installed && info.checking) text = t('Vérification…', 'Checking…');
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
        } else if (!info.installed && info.checking) {
            card.appendChild(paragraph(t('Zaalis cherche Claude Code et votre abonnement sur ce PC…', 'Zaalis is looking for Claude Code and your subscription on this PC…'), 'chatgpt-sub-wait'));
        } else if (!info.installed) {
            const command = document.createElement('code');
            command.className = 'cc-command';
            command.textContent = info.installHint || 'winget install Anthropic.ClaudeCode';
            card.appendChild(paragraph(t('Installez Claude Code (commande à lancer dans un terminal), puis vérifiez à nouveau :', 'Install Claude Code (run in a terminal), then check again:')));
            card.appendChild(command);
            if (info.canAutoInstall) actions.appendChild(button(t('Installer Claude Code', 'Install Claude Code'), 'btn-primary', () => startJob('install'), busy));
            actions.append(
                button(t('Copier la commande', 'Copy command'), 'btn-ghost', async () => { try { await navigator.clipboard.writeText(command.textContent); } catch { /* clipboard refused: the text stays on screen */ } }),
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
            card.appendChild(quotaBlock(info));
            card.appendChild(fallbackBlock(info));
            const detail = [info.account, info.version && `Claude Code ${info.version}`].filter(Boolean).join(' · ');
            if (detail) card.appendChild(paragraph(detail, 'account-sub-note'));
            actions.appendChild(info.enabled
                ? button(t('Désactiver', 'Turn off'), 'btn-ghost', () => setEnabled(false))
                : button(t('Activer', 'Turn on'), 'btn-primary', () => setEnabled(true)));
            actions.appendChild(button(t('Vérifier à nouveau', 'Check again'), 'btn-ghost', refresh, busy));
            actions.appendChild(button(t('Diagnostiquer', 'Diagnose'), 'btn-ghost', runDiagnostic, busy || !!(diag && diag.running)));
        }
        if (!job && info.installed && info.updateAvailable) {
            card.appendChild(paragraph(t(`Mise à jour disponible : ${info.version} → ${info.latest}.`, `Update available: ${info.version} → ${info.latest}.`), 'account-sub-note'));
            actions.appendChild(button(t('Mettre à jour', 'Update'), 'btn-ghost', () => startJob('update'), busy || !!flow));
        }
        card.appendChild(actions);
        if (diag) card.appendChild(diagnosticBlock());
        if (lastError) {
            const error = paragraph(lastError, 'chatgpt-sub-error');
            error.setAttribute('role', 'alert');
            card.appendChild(error);
        }
        return card;
    }

    window.ZaalisClaudeCode = { row, refresh, button, paragraph, fallbackBlock, untilReset, clock };
})();
