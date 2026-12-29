// Gemini subscription (beta channel): one card in Settings › Subscriptions,
// built like the Claude card. It uses Google's official Antigravity CLI (agy)
// installed on this PC: signing in happens in the browser on Google's page, and
// Zaalis never sees the login.
(() => {
    'use strict';
    const en = () => state.language === 'en';
    const t = (fr, english) => (en() ? english : fr);
    const ui = () => window.ZaalisClaudeCode;
    let job = null;           // install, update, sign-in or sign-out in progress: { action, timer }
    let busy = false;
    let lastError = '';
    let diag = null;          // last diagnostic: { running } or { steps, ok, ms }

    const JOB_ERRORS = {
        download_failed: ['Le téléchargement Google a échoué. Vérifiez la connexion, puis relancez l’installation.', 'The Google download failed. Check your connection and retry.'],
        checksum_failed: ['Le fichier téléchargé n’a pas passé la vérification d’intégrité.', 'The downloaded file did not pass its integrity check.'],
        permission_denied: ['Windows a refusé la permission d’installer Antigravity CLI.', 'Windows denied permission to install Antigravity CLI.'],
        binary_missing: ['Après l’installation, Windows n’a pas pu lancer agy.exe.', 'Windows could not run agy.exe after installation.'],
        command_failed: ['La commande Antigravity a échoué.', 'The Antigravity command failed.'],
    };

    function apply(providers) {
        if (!Array.isArray(providers)) return;
        window.compatProviders = providers;
        renderCompatModelOptions();
        if (modelSelect.value === 'compat:antigravity') updateSubmodelDropdown();
        window.refreshAgentCatalog?.();
        renderCompatKeyFields();
    }
    async function call(method, url, body) {
        let response;
        try {
            response = await fetch('/api/antigravity/' + url, {
                method, headers: body ? { 'Content-Type': 'application/json' } : undefined,
                body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(120000),
            });
        } catch { throw new Error(t('Le serveur local de Zaalis ne répond pas. Vérifiez à nouveau.', 'The local Zaalis server is not responding. Check again.')); }
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || t('Action impossible.', 'Action failed.'));
        return data;
    }
    const rerender = () => renderCompatKeyFields();

    async function refresh() {
        if (busy) return;
        busy = true; lastError = ''; rerender();
        try { apply((await call('GET', 'status?refresh=1')).providers); }
        catch (error) { lastError = error.message; }
        busy = false; rerender();
    }
    function stopJob(cancel) {
        if (!job) return;
        clearTimeout(job.timer);
        if (cancel) call('DELETE', 'action').catch(() => {});
        job = null;
    }
    function updateMessage(before, providers) {
        const now = (providers || []).find(item => item.antigravity)?.antigravity?.version || '';
        return before && now && before !== now
            ? t(`Antigravity CLI est passé de la version ${before} à ${now}.`, `Antigravity CLI was updated from version ${before} to ${now}.`)
            : t(`Antigravity CLI est déjà à jour${now ? ` (${now})` : ''}.`, `Antigravity CLI is already up to date${now ? ` (${now})` : ''}.`);
    }
    async function pollJob() {
        if (!job) return;
        const current = job;
        try {
            const data = await call('GET', 'status');
            if (job !== current) return;
            const state = data.job?.state;
            if (state === 'running') { current.timer = setTimeout(pollJob, 1500); return; }
            stopJob(false);
            if (state === 'error') {
                const text = JOB_ERRORS[data.job.error] || JOB_ERRORS.command_failed;
                lastError = t(text[0], text[1]);
            }
            // The job is over: read the account again (signed in, installed, up to date).
            const fresh = await call('GET', 'status?refresh=1').catch(() => data);
            apply(fresh.providers);
            if (state === 'done') {
                const message = {
                    install: t('Antigravity CLI est installé : connectez-vous pour terminer.', 'Antigravity CLI is installed: sign in to finish.'),
                    update: updateMessage(current.version, fresh.providers),
                    login: t('Abonnement connecté : choisissez un modèle Gemini dans la liste.', 'Subscription connected: pick a Gemini model in the list.'),
                    logout: t('Compte Google déconnecté.', 'Google account signed out.'),
                }[current.action];
                if (message) window.showToast?.('Gemini', message);
            }
        } catch (error) {
            // The server is busy: try again.
            if (job === current) current.timer = setTimeout(pollJob, 1500);
            return;
        }
        rerender();
    }
    async function startJob(action) {
        if (job || busy) return;
        busy = true; lastError = ''; diag = null; rerender();
        try {
            const data = await call('POST', 'action', { action });
            if (data.job?.state === 'running') job = { action, version: window.compatProviders?.find(item => item.antigravity)?.antigravity?.version || '', timer: setTimeout(pollJob, 1500) };
        } catch (error) { lastError = error.message; }
        busy = false; rerender();
    }
    async function runDiagnostic() {
        if (diag?.running || job) return;
        diag = { running: true }; lastError = ''; rerender();
        try {
            const data = await call('POST', 'diagnose');
            diag = { steps: data.steps || [], ok: !!data.ok, ms: data.ms || 0 };
            apply(data.providers);
        } catch (error) { diag = null; lastError = error.message; rerender(); }
    }
    async function saveFallback(next) {
        try { apply((await call('PUT', 'fallback', next)).providers); }
        catch (error) { lastError = error.message; rerender(); }
    }
    async function setEnabled(enabled) {
        try { apply((await call('PUT', 'enabled', { enabled })).providers); }
        catch (error) { lastError = error.message; rerender(); }
    }

    const WINDOWS = { '5h': ['Session (5 h)', 'Session (5 h)'], weekly: ['7 jours', '7 days'] };
    const groupName = (name) => /gemini/i.test(name) ? 'Gemini' : /claude|gpt/i.test(name) ? 'Claude / GPT' : name;
    function quotaBlock(info) {
        const { paragraph, untilReset, clock } = ui();
        const box = document.createElement('div');
        box.className = 'cc-quota ag-quota';
        const limits = Array.isArray(info.quota) ? info.quota : [];
        if (!limits.length) { box.appendChild(paragraph(t('Quota : indisponible pour le moment (lancez le diagnostic).', 'Quota: unavailable for now (run the diagnostic).'), 'account-sub-note')); return box; }
        for (const limit of limits) {
            const share = limit.utilization == null ? null : Math.round(limit.utilization * 100);
            const level = limit.disabled ? 'low' : share != null && share >= 90 ? 'high' : share != null && share >= 70 ? 'mid' : 'low';
            const line = document.createElement('div');
            line.className = 'cc-quota-line';
            const label = document.createElement('span');
            const windowName = WINDOWS[limit.window] ? WINDOWS[limit.window][en() ? 1 : 0] : limit.window;
            label.textContent = `${groupName(limit.group)} · ${windowName}`;
            const bar = document.createElement('div');
            bar.className = `cc-bar ${level}`;
            bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100');
            if (share != null) bar.setAttribute('aria-valuenow', String(Math.min(share, 100)));
            const fill = document.createElement('i');
            fill.style.width = `${share == null ? 0 : Math.min(share, 100)}%`;
            bar.appendChild(fill);
            const reset = limit.resetsAt ? untilReset(limit.resetsAt) : '';
            const text = document.createElement('small');
            text.textContent = limit.disabled
                ? t('ne s’applique pas en ce moment', 'not applied right now')
                : (share == null ? t('utilisation inconnue', 'usage unknown') : share >= 100 ? t('limite atteinte', 'limit reached') : t(`${share} % utilisé`, `${share}% used`))
                    + (reset ? t(` · remise à zéro dans ${reset}`, ` · resets in ${reset}`) : '');
            line.append(label, bar, text);
            box.appendChild(line);
        }
        const when = Math.max(...limits.map((limit) => limit.at || 0));
        if (when) box.appendChild(paragraph(t(`Mesuré à ${clock(when)}.`, `Measured at ${clock(when)}.`), 'account-sub-note'));
        return box;
    }
    function diagnosticBlock() {
        const { paragraph } = ui();
        const box = document.createElement('div');
        box.className = 'cc-diag';
        if (diag.running) { box.appendChild(paragraph(t('Diagnostic en cours… (une requête minuscule est envoyée)', 'Running the diagnostic… (one tiny request is sent)'), 'chatgpt-sub-wait')); return box; }
        const seconds = (ms) => (ms / 1000).toFixed(1);
        const TEXT = {
            program: (s) => s.state === 'ok' ? t(`Antigravity CLI installé (version ${s.version || '?'})`, `Antigravity CLI installed (version ${s.version || '?'})`) : t('Antigravity CLI est introuvable sur ce PC', 'Antigravity CLI was not found on this PC'),
            version: (s) => s.state === 'ok' ? t('Version compatible', 'Compatible version') : t(`Version trop ancienne (${s.current} → ${s.minimum} minimum)`, `Version too old (${s.current} → ${s.minimum} minimum)`),
            login: (s) => s.state === 'ok' ? t(`Connecté avec votre compte Google${s.account ? ` (${s.account})` : ''}`, `Signed in with your Google account${s.account ? ` (${s.account})` : ''}`) : t('Non connecté', 'Not signed in'),
            models: (s) => s.state === 'ok' ? t(`${s.count} modèles disponibles`, `${s.count} models available`) : t('Aucun modèle disponible pour ce compte', 'No model available for this account'),
            request: (s) => s.state === 'fail' ? t(`Requête de test refusée : ${s.message || s.code}`, `Test request refused: ${s.message || s.code}`)
                : s.state === 'warn' ? t('Requête envoyée mais réponse vide', 'Request sent but the answer was empty') : t(`Requête de test réussie en ${seconds(s.ms)} s (premier mot en ${seconds(s.firstMs)} s)`, `Test request succeeded in ${seconds(s.ms)} s (first word in ${seconds(s.firstMs)} s)`),
            quota: (s) => {
                const worst = Math.round((s.worst || 0) * 100);
                return s.state === 'skip' ? t('Quota non communiqué', 'Quota not reported') : s.state === 'fail' ? t('Limite Gemini atteinte', 'Gemini limit reached')
                    : s.state === 'warn' ? t(`Quota presque atteint (${worst} %)`, `Quota nearly reached (${worst}%)`) : t(`Quota correct (${worst} % utilisé)`, `Quota fine (${worst}% used)`);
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
        const { button, paragraph, fallbackBlock } = ui();
        const info = provider.antigravity || {};
        const card = document.createElement('div');
        card.className = 'chatgpt-sub account-sub-card claude-code-card';
        card.dataset.compatProvider = provider.id;
        card.dataset.search = `${provider.label} gemini google antigravity abonnement subscription beta`.toLowerCase();

        const head = document.createElement('div');
        head.className = 'settings-status-row';
        const title = document.createElement('strong');
        title.className = 'account-sub-label';
        title.textContent = t('Gemini (abonnement)', 'Gemini (subscription)');
        const badge = document.createElement('span');
        badge.className = 'beta-badge'; badge.textContent = t('Bêta', 'Beta');
        title.appendChild(badge);
        const stateLabel = document.createElement('strong');
        stateLabel.className = 'account-sub-status';
        let text;
        if (job) text = { install: t('Installation en cours…', 'Installing…'), update: t('Mise à jour en cours…', 'Updating…'), login: t('Connexion en cours…', 'Signing in…'), logout: t('Déconnexion en cours…', 'Signing out…') }[job.action];
        else if (!info.installed && info.checking) text = t('Vérification…', 'Checking…');
        else if (!info.installed) text = t('Antigravity CLI absent', 'Antigravity CLI missing');
        else if (info.reason === 'update') text = t('Mise à jour nécessaire', 'Update required');
        else if (!info.loggedIn) text = t('Non connecté', 'Not connected');
        else if (!info.ready) text = t('Catalogue indisponible', 'Model catalog unavailable');
        else if (!info.enabled) text = t('Désactivé', 'Disabled');
        else text = t('Abonnement Gemini connecté', 'Gemini subscription connected');
        stateLabel.textContent = text;
        stateLabel.classList.toggle('connected', !job && !!info.ready && !!info.enabled);
        head.append(title, stateLabel);
        card.appendChild(head);

        card.appendChild(paragraph(t(
            'Utilise votre abonnement Google AI (Gemini) par le programme officiel Antigravity CLI installé sur ce PC, jamais une clé API. Zaalis ne voit jamais vos identifiants. Les outils de l’agent restent ceux de Zaalis.',
            'Uses your Google AI (Gemini) subscription through the official Antigravity CLI program installed on this PC, never an API key. Zaalis never sees your credentials. The agent keeps using Zaalis’s own tools.'), 'account-sub-note'));

        const actions = document.createElement('div');
        actions.className = 'chatgpt-sub-actions';
        if (job) {
            card.appendChild(paragraph(job.action === 'login'
                ? t('La page Google s’ouvre dans votre navigateur : connectez-vous, puis revenez ici. La suite est automatique.', 'The Google page opens in your browser: sign in, then come back here. The rest is automatic.')
                : t('Cela peut prendre quelques minutes.', 'This can take a few minutes.'), 'chatgpt-sub-wait'));
            actions.appendChild(button(t('Annuler', 'Cancel'), 'btn-ghost', () => { stopJob(true); rerender(); }));
        } else if (!info.installed && info.checking) {
            card.appendChild(paragraph(t('Zaalis cherche Antigravity CLI et votre abonnement sur ce PC…', 'Zaalis is looking for Antigravity CLI and your subscription on this PC…'), 'chatgpt-sub-wait'));
        } else if (!info.installed) {
            const command = document.createElement('code');
            command.className = 'cc-command';
            command.textContent = info.installHint || 'irm https://antigravity.google/cli/install.ps1 | iex';
            card.appendChild(paragraph(t('Installez Antigravity CLI (commande à lancer dans PowerShell), puis vérifiez à nouveau :', 'Install Antigravity CLI (run in PowerShell), then check again:')));
            card.appendChild(command);
            if (info.canAutoInstall) actions.appendChild(button(t('Installer Antigravity CLI', 'Install Antigravity CLI'), 'btn-primary', () => startJob('install'), busy));
            actions.append(
                button(t('Copier la commande', 'Copy command'), 'btn-ghost', async () => { try { await navigator.clipboard.writeText(command.textContent); } catch { /* clipboard refused: the text stays on screen */ } }),
                button(t('Vérifier à nouveau', 'Check again'), info.canAutoInstall ? 'btn-ghost' : 'btn-primary', refresh, busy));
        } else if (info.reason === 'update') {
            card.appendChild(paragraph(t(`Antigravity CLI ${info.version || ''} est trop ancien : mettez-le à jour.`, `Antigravity CLI ${info.version || ''} is too old: update it.`), 'chatgpt-sub-error'));
            actions.append(
                button(t('Mettre à jour', 'Update'), 'btn-primary', () => startJob('update'), busy),
                button(t('Vérifier à nouveau', 'Check again'), 'btn-ghost', refresh, busy));
        } else if (!info.loggedIn) {
            actions.append(
                button(t('Se connecter avec Google', 'Sign in with Google'), 'btn-primary', () => startJob('login'), busy),
                button(t('Vérifier à nouveau', 'Check again'), 'btn-ghost', refresh, busy));
        } else {
            card.appendChild(paragraph(t('Facturation : votre abonnement Google AI (pas l’API).', 'Billing: your Google AI subscription (not the API).'), 'cc-billing'));
            if (!info.ready) card.appendChild(paragraph(t('Antigravity CLI n’a renvoyé aucun modèle : vérifiez à nouveau ou lancez le diagnostic.', 'Antigravity CLI returned no model: check again or run the diagnostic.'), 'chatgpt-sub-error'));
            card.appendChild(quotaBlock(info));
            card.appendChild(fallbackBlock(info, saveFallback, 'Gemini'));
            const detail = [info.account, info.version && `Antigravity CLI ${info.version}`, info.models?.length && t(`${info.models.length} modèles`, `${info.models.length} models`)].filter(Boolean).join(' · ');
            if (detail) card.appendChild(paragraph(detail, 'account-sub-note'));
            actions.appendChild(info.enabled
                ? button(t('Désactiver', 'Turn off'), 'btn-ghost', () => setEnabled(false))
                : button(t('Activer', 'Turn on'), 'btn-primary', () => setEnabled(true)));
            actions.append(
                button(t('Vérifier à nouveau', 'Check again'), 'btn-ghost', refresh, busy),
                button(t('Diagnostiquer', 'Diagnose'), 'btn-ghost', runDiagnostic, busy || !!diag?.running),
                button(t('Mettre à jour', 'Update'), 'btn-ghost', () => startJob('update'), busy),
                button(t('Se déconnecter', 'Sign out'), 'btn-ghost', () => startJob('logout'), busy));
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

    window.ZaalisAntigravity = { row, refresh };
})();
