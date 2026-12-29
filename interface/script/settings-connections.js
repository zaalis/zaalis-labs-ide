// ----- Opale (notes application) -----
// The server detects a running or installed Opale; one click stores the
// user's consent and the agent gets the vault tools on its next run.
function opaleText(fr, en) { return state.language === 'en' ? en : fr; }
function renderOpale(status) {
    const label = $('#opale-status');
    if (!label) return;
    const name = status && status.version ? `Opale ${status.version}` : 'Opale';
    const ready = !!(status && status.detected);
    label.textContent = !status ? opaleText('État d’Opale indisponible', 'Opale status unavailable')
        : !ready ? opaleText('Opale n’est pas installé sur ce PC', 'Opale is not installed on this PC')
        : !status.connected ? opaleText(`${name} est prêt — non activé`, `${name} is ready — not enabled`)
        : status.running ? opaleText(`Activé — ${name} est ouvert et répond (port ${status.port})`, `Enabled — ${name} is responding (port ${status.port})`)
        : opaleText('Activé — Opale est fermé', 'Enabled — Opale is closed');
    $('#opale-connect').hidden = !(ready && !status.connected);
    $('#opale-disconnect').hidden = !(ready && status.connected);
    $('#opale-open').hidden = !(ready && !status.running);
    $('#opale-readonly-row').hidden = !(ready && status.connected);
    $('#opale-readonly').checked = !!(status && status.readOnly);
    const live = $('#opale-live');
    live.hidden = !(ready && status.running);
    $('#opale-vault').textContent = live.hidden ? '' : [
        status.vault && status.vault.name ? opaleText(`Coffre « ${status.vault.name} »`, `Vault “${status.vault.name}”`) : opaleText('Aucun coffre ouvert', 'No vault open'),
        status.tools && status.tools.length ? opaleText(`${status.tools.length} outils`, `${status.tools.length} tools`) : '',
    ].filter(Boolean).join(' · ');
}
function showOpaleError(message) {
    const box = $('#opale-error');
    if (!box) return;
    box.textContent = message || '';
    box.hidden = !message;
}
async function opaleRequest(method, route, body) {
    const response = await fetch(route, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || opaleText(uiText('Opale ne répond pas.'), 'Opale is not responding.'));
    return data;
}
async function loadOpaleStatus() {
    try { const status = await opaleRequest('GET', '/api/opale/status'); renderOpale(status); return status; }
    catch { renderOpale(null); return null; }
}
async function connectOpale(button) {
    showOpaleError('');
    if (button) button.disabled = true;
    try {
        const status = await opaleRequest('POST', '/api/opale/connect');
        renderOpale(status);
        const vault = status.vault && status.vault.name ? ` « ${status.vault.name} »` : '';
        showToast('Opale', opaleText(`Coffre${vault} relié. L’assistant peut travailler dans vos notes.`, `Vault${vault} linked. The assistant can work in your notes.`), { icon: '✓' });
        return true;
    } catch (error) {
        showOpaleError(error.message);
        if (!$('#settings-modal')?.classList.contains('active')) showToast('Opale', error.message, { icon: '!' });
        return false;
    } finally {
        if (button) button.disabled = false;
    }
}
$('#opale-connect')?.addEventListener('click', event => connectOpale(event.currentTarget));
$('#opale-disconnect')?.addEventListener('click', async () => {
    showOpaleError('');
    try { renderOpale(await opaleRequest('DELETE', '/api/opale/connect')); }
    catch (error) { showOpaleError(error.message); }
});
$('#opale-open')?.addEventListener('click', async () => {
    showOpaleError('');
    try { renderOpale(await opaleRequest('POST', '/api/opale/open')); }
    catch (error) { showOpaleError(error.message); }
});
$('#opale-readonly')?.addEventListener('change', async event => {
    showOpaleError('');
    try { renderOpale(await opaleRequest('POST', '/api/opale/readonly', { readOnly: event.target.checked })); }
    catch (error) { event.target.checked = !event.target.checked; showOpaleError(error.message); }
});

// ----- Blender: built-in MCP connection, with a guided install -------------
let blenderStatus = null;
let blenderInstallPoll = null;
let blenderStarting = false;   // "Ouvrir Blender" was clicked and Blender is on its way up
function showBlenderError(message, box = $('#blender-error')) {
    if (!box) return;
    box.textContent = message || '';
    box.hidden = !message;
}
function renderBlender(status) {
    blenderStatus = status;
    const label = $('#blender-status');
    if (!label) return;
    const state = status ? status.state : '';
    const name = status && status.version ? `Blender ${status.version}` : 'Blender';
    const needsAddon = status && status.addon && !status.addon.installed;
    const en = window.document.documentElement.lang === 'en';
    label.textContent = !status ? uiText('État de Blender indisponible')
        : state === 'missing' ? uiText('Blender n’est pas installé sur ce PC')
        : state === 'unsupported' ? (en ? `${name} detected. Version ${status.minVersion} or later is required.` : `${name} détecté — la version ${status.minVersion} ou plus récente est requise`)
        : state === 'install' ? (en ? `${name} detected. ${needsAddon ? 'Install' : 'Enable'} the MCP add-on.` : `${name} détecté — add-on MCP à ${needsAddon ? 'installer' : 'activer'}`)
        : !status.connected ? `${name} ${uiText('est prêt — non activé')}`
        : status.reachable ? (en ? `Enabled — ${name} is running and responding` : `Activé — ${name} est ouvert et répond`)
        : blenderStarting ? uiText('Activé — Blender démarre…')
        : status.running ? (en ? `Enabled — Blender is running but the add-on is unresponsive (port ${status.port})` : `Activé — Blender est ouvert mais son add-on ne répond pas (port ${status.port})`)
        : uiText('Activé — Blender est fermé');
    const ready = state === 'ready';
    $('#blender-install').hidden = state !== 'install';
    $('#blender-connect').hidden = !(ready && !status.connected);
    $('#blender-disconnect').hidden = !(ready && status.connected);
    $('#blender-open').hidden = !(ready && !status.running && !status.reachable) || blenderStarting;
    renderReadOnly('blender', status);
    renderBlenderInstall();
}
async function blenderRequest(method, route, body) {
    const response = await fetch(route, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || uiText('Blender ne répond pas.'));
    return data;
}
async function loadBlenderStatus() {
    try { const status = await blenderRequest('GET', '/api/blender/status'); renderBlender(status); return status; }
    catch { renderBlender(null); return null; }
}
// The install window: two checks the user can act on, what will change in
// Blender, and an explicit yes. Nothing is installed without all three.
function renderBlenderInstall() {
    const modal = $('#blender-install-modal');
    if (!modal || !modal.classList.contains('active')) return;
    const status = blenderStatus;
    const setCheck = (id, state, text) => { const item = $('#' + id); item.dataset.state = state; item.querySelector('.blender-check-text').textContent = text; };
    const en = state.language === 'en';
    const found = !!(status && status.found);
    const supported = found && status.state !== 'unsupported';
    setCheck('blender-check-version', !status ? 'pending' : supported ? 'ok' : 'error',
        !status ? uiText('Recherche de Blender…')
            : !found ? uiText('Blender est introuvable sur ce PC.')
            : supported ? (en ? `Blender ${status.version} detected (requires ${status.minVersion} or later).` : `Blender ${status.version} détecté (version ${status.minVersion} ou plus récente requise).`)
            : (en ? `Blender ${status.version} is too old. Version ${status.minVersion} or later is required.` : `Blender ${status.version} est trop ancien : la version ${status.minVersion} ou plus récente est requise.`));
    const closed = supported && !status.running;
    setCheck('blender-check-closed', !supported ? 'pending' : closed ? 'ok' : 'error',
        !supported || closed ? uiText('Blender est fermé.') : uiText('Blender est ouvert : fermez-le pour continuer (il écraserait ces réglages en quittant).'));
    const present = !!(status && status.addon && status.addon.installed);
    $('#blender-step-addon').textContent = present
        ? (state.language === 'en'
            ? `Configure the Zaalis Blender bridge (installed: ${status.addon.version}, bundled: ${status.addonVersion}).`
            : `Configurer le pont Blender Zaalis (installé : ${status.addon.version}, fourni : ${status.addonVersion}).`)
        : (state.language === 'en'
            ? `Install the Zaalis Blender bridge (version ${status ? status.addonVersion : ''}), included with zaalis IDE.`
            : `Installer le pont Blender Zaalis (version ${status ? status.addonVersion : ''}), fourni avec zaalis IDE.`);
    const busy = modal.dataset.busy === 'true';
    $('#blender-install-confirm').disabled = busy || !closed || !$('#blender-consent').checked || status.state !== 'install';
    $('#blender-install-confirm').textContent = busy ? uiText('Installation…') : uiText('Installer');
    $('#blender-install-cancel').disabled = busy;
    $('#blender-consent').disabled = busy;
}
function closeBlenderInstall() {
    clearInterval(blenderInstallPoll);
    blenderInstallPoll = null;
    $('#blender-install-modal').classList.remove('active');
}
function openBlenderInstall() {
    const modal = $('#blender-install-modal');
    modal.dataset.busy = 'false';
    $('#blender-consent').checked = false;
    showBlenderError('', $('#blender-install-error'));
    modal.classList.add('active');
    renderBlenderInstall();
    loadBlenderStatus();
    // Closing Blender is the one thing the user has to do: watch for it.
    clearInterval(blenderInstallPoll);
    blenderInstallPoll = setInterval(() => { if (modal.dataset.busy !== 'true') loadBlenderStatus(); }, 2500);
    $('#blender-consent').focus();
}
$('#blender-install')?.addEventListener('click', openBlenderInstall);
$('#blender-install-cancel')?.addEventListener('click', closeBlenderInstall);
$('#blender-consent')?.addEventListener('change', renderBlenderInstall);
$('#blender-install-modal')?.addEventListener('keydown', event => {
    if (event.key === 'Escape' && $('#blender-install-modal').dataset.busy !== 'true') { event.stopPropagation(); closeBlenderInstall(); }
});
$('#blender-install-confirm')?.addEventListener('click', async () => {
    const modal = $('#blender-install-modal');
    const errorBox = $('#blender-install-error');
    showBlenderError('', errorBox);
    modal.dataset.busy = 'true';
    renderBlenderInstall();
    try {
        const status = await blenderRequest('POST', '/api/blender/install', { consent: true });
        modal.dataset.busy = 'false';
        closeBlenderInstall();
        renderBlender(status);
        showBlenderError('');
        showToast('Blender', uiText('Blender MCP est installé et activé. Ouvrez Blender : l’assistant peut y travailler.'), { icon: '✓', duration: 7000 });
    } catch (error) {
        modal.dataset.busy = 'false';
        showBlenderError(error.message, errorBox);
        await loadBlenderStatus();
    }
});
$('#blender-connect')?.addEventListener('click', async () => {
    showBlenderError('');
    try { renderBlender(await blenderRequest('POST', '/api/blender/connect')); }
    catch (error) { showBlenderError(error.message); loadBlenderStatus(); }
});
$('#blender-disconnect')?.addEventListener('click', async () => {
    showBlenderError('');
    try { renderBlender(await blenderRequest('DELETE', '/api/blender/connect')); }
    catch (error) { showBlenderError(error.message); }
});
$('#blender-open')?.addEventListener('click', async event => {
    showBlenderError('');
    const button = event.currentTarget;
    button.disabled = true;
    try {
        await blenderRequest('POST', '/api/blender/open');
        // Blender takes a few seconds to start and its add-on a moment more.
        blenderStarting = true;
        for (let attempt = 0; attempt < 20; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 1500));
            const status = await loadBlenderStatus();
            if (status && status.reachable) break;
        }
    } catch (error) { showBlenderError(error.message); }
    finally { blenderStarting = false; button.disabled = false; renderBlender(blenderStatus); }
});

// ----- Houdini and Maya: same settings block and install window as Blender ----
function renderReadOnly(app, status) {
    const row = $(`#${app}-readonly-row`);
    if (!row) return;
    row.hidden = !(status && status.state === 'ready' && status.connected);
    $(`#${app}-readonly`).checked = !!(status && status.readOnly);
}
const DCC_APPS = { houdini: 'Houdini', maya: 'Maya' };
const dccStatus = {};
let dccInstalling = '';        // application shown by the install window
let dccInstallPoll = null;
async function dccRequest(method, route, body) {
    const response = await fetch(route, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || (state.language === 'en' ? 'The application is not responding.' : 'Le logiciel ne répond pas.'));
    return data;
}
function renderDcc(app, status) {
    dccStatus[app] = status;
    const label = $(`#${app}-status`);
    if (!label) return;
    const en = state.language === 'en';
    const name = status && status.version ? `${DCC_APPS[app]} ${status.version}` : DCC_APPS[app];
    const phase = status ? status.state : '';
    label.textContent = !status ? (en ? `${name} status unavailable` : `État de ${name} indisponible`)
        : phase === 'missing' ? (en ? `${name} is not installed on this PC` : `${name} n’est pas installé sur ce PC`)
        : phase === 'install' ? (en ? `${name} detected. ${status.installed ? 'Update' : 'Install'} the MCP bridge.` : `${name} détecté — pont MCP à ${status.installed ? 'mettre à jour' : 'installer'}`)
        : !status.connected ? (en ? `${name} is ready — not enabled` : `${name} est prêt — non activé`)
        : status.reachable ? (en ? `Enabled — ${name} is responding (port ${status.port})` : `Activé — ${name} est ouvert et répond (port ${status.port})`)
        : status.running ? (en ? `Enabled — restart ${DCC_APPS[app]} to load the bridge` : `Activé — redémarrez ${DCC_APPS[app]} pour charger le pont`)
        : (en ? `Enabled — ${DCC_APPS[app]} is closed` : `Activé — ${DCC_APPS[app]} est fermé`);
    const ready = phase === 'ready';
    $(`#${app}-install`).hidden = phase !== 'install';
    $(`#${app}-connect`).hidden = !(ready && !status.connected);
    $(`#${app}-disconnect`).hidden = !(ready && status.connected);
    $(`#${app}-open`).hidden = !(ready && !status.running && !status.reachable);
    renderReadOnly(app, status);
    renderDccLive(app, status);
    renderDccInstall();
}
// What is open right now, and which window the assistant drives when there are several.
function renderDccLive(app, status) {
    const box = $(`#${app}-live`);
    if (!box) return;
    box.hidden = !(status && status.reachable);
    if (box.hidden) return;
    const en = state.language === 'en';
    const untitled = en ? 'unsaved scene' : 'scène non enregistrée';
    const sceneName = item => (item.scene || '').split(/[\\/]/).pop() || untitled;
    const sessions = status.sessions || [];
    const active = sessions.find(item => item.active) || { scene: status.scene };
    const picker = $(`#${app}-sessions`);
    picker.hidden = sessions.length < 2;
    // Rebuilt only when something changed, so a button keeps its focus.
    const key = JSON.stringify(sessions.map(item => [item.pid, item.port, item.scene, item.active]));
    if (picker.dataset.key !== key) {
        picker.dataset.key = key;
        picker.replaceChildren(...sessions.map(item => {
            const button = Object.assign(window.document.createElement('button'), {
                type: 'button', className: 'dcc-session', textContent: sceneName(item),
                title: `${item.scene || untitled} — port ${item.port}`,
            });
            button.dataset.pid = item.pid;
            button.setAttribute('aria-pressed', String(!!item.active));
            return button;
        }));
    }
    $(`#${app}-scene`).textContent = [
        sessions.length > 1 ? `${sessions.length} sessions` : sceneName(active),
        status.tools ? (en ? `${status.tools} tools` : `${status.tools} outils`) : '',
        status.busy ? (en ? 'working…' : 'en cours de travail…') : '',
    ].filter(Boolean).join(' · ');
    box.dataset.busy = String(!!status.busy);
}
async function loadDccStatus(app) {
    try { renderDcc(app, await dccRequest('GET', `/api/${app}/status`)); }
    catch { renderDcc(app, null); }
}
function renderDccInstall() {
    const modal = $('#dcc-install-modal');
    const app = dccInstalling;
    if (!modal || !app || !modal.classList.contains('active')) return;
    const en = state.language === 'en';
    const status = dccStatus[app];
    const label = DCC_APPS[app];
    const found = !!(status && status.found);
    $('#dcc-install-logo').src = `image/${app}.png`;
    $('#dcc-install-name').textContent = en ? `Install ${label} MCP` : `Installer ${label} MCP`;
    $('#dcc-install-intro').textContent = en ? `zaalis IDE will prepare ${label} so the assistant can work in it.` : `zaalis IDE va préparer ${label} pour que l’assistant puisse y travailler.`;
    const check = $('#dcc-check-version');
    check.dataset.state = !status ? 'pending' : found ? 'ok' : 'error';
    check.querySelector('.blender-check-text').textContent = !status ? (en ? `Looking for ${label}…` : `Recherche de ${label}…`)
        : !found ? (en ? `${label} could not be found on this computer.` : `${label} est introuvable sur ce PC.`)
        : (en ? `${label} detected: ${status.versions.join(', ')}.` : `${label} détecté : ${status.versions.join(', ')}.`);
    const steps = en
        ? [`Copy the Zaalis ${label} bridge, included with zaalis IDE.`, `Declare it to ${label} so that it starts with it. Restart ${label} if it is open.`, 'Give it its own local port and a new key at every start.']
        : [`Copier le pont ${label} Zaalis, fourni avec zaalis IDE.`, `Le déclarer à ${label} pour qu’il démarre avec lui. Redémarrez ${label} s’il est ouvert.`, 'Lui donner son propre port local et une nouvelle clé à chaque démarrage.'];
    if (status && status.legacy) steps.push(en
        ? 'Set aside the former houdini-mcp package (renamed, not deleted): it uses the Blender port.'
        : 'Mettre de côté l’ancien paquet houdini-mcp (renommé, pas supprimé) : il occupe le port de Blender.');
    $('#dcc-install-steps').replaceChildren(...steps.map(text => Object.assign(window.document.createElement('li'), { textContent: text })));
    const busy = modal.dataset.busy === 'true';
    $('#dcc-install-confirm').disabled = busy || !found || !$('#dcc-consent').checked || status.state !== 'install';
    $('#dcc-install-confirm').textContent = busy ? uiText('Installation…') : uiText('Installer');
    $('#dcc-install-cancel').disabled = busy;
    $('#dcc-consent').disabled = busy;
}
function closeDccInstall() {
    clearInterval(dccInstallPoll);
    dccInstallPoll = null;
    $('#dcc-install-modal').classList.remove('active');
}
function openDccInstall(app) {
    const modal = $('#dcc-install-modal');
    dccInstalling = app;
    modal.dataset.busy = 'false';
    $('#dcc-consent').checked = false;
    showBlenderError('', $('#dcc-install-error'));
    modal.classList.add('active');
    renderDccInstall();
    loadDccStatus(app);
    clearInterval(dccInstallPoll);
    dccInstallPoll = setInterval(() => { if (modal.dataset.busy !== 'true') loadDccStatus(app); }, 4000);
    $('#dcc-consent').focus();
}
$('#dcc-install-cancel')?.addEventListener('click', closeDccInstall);
$('#dcc-consent')?.addEventListener('change', renderDccInstall);
$('#dcc-install-modal')?.addEventListener('keydown', event => {
    if (event.key === 'Escape' && $('#dcc-install-modal').dataset.busy !== 'true') { event.stopPropagation(); closeDccInstall(); }
});
$('#dcc-install-confirm')?.addEventListener('click', async () => {
    const modal = $('#dcc-install-modal');
    const errorBox = $('#dcc-install-error');
    const app = dccInstalling;
    showBlenderError('', errorBox);
    modal.dataset.busy = 'true';
    renderDccInstall();
    try {
        const status = await dccRequest('POST', `/api/${app}/install`, { consent: true });
        modal.dataset.busy = 'false';
        closeDccInstall();
        renderDcc(app, status);
        showBlenderError('', $(`#${app}-error`));
        showToast(DCC_APPS[app], state.language === 'en'
            ? `${DCC_APPS[app]} MCP is installed and enabled. Open (or restart) ${DCC_APPS[app]}.`
            : `${DCC_APPS[app]} MCP est installé et activé. Ouvrez (ou redémarrez) ${DCC_APPS[app]}.`, { icon: '✓', duration: 7000 });
    } catch (error) {
        modal.dataset.busy = 'false';
        showBlenderError(error.message, errorBox);
        await loadDccStatus(app);
    }
});
for (const app of Object.keys(DCC_APPS)) {
    const act = (suffix, run) => $(`#${app}-${suffix}`)?.addEventListener('click', async () => {
        const errorBox = $(`#${app}-error`);
        showBlenderError('', errorBox);
        try { await run(); }
        catch (error) { showBlenderError(error.message, errorBox); loadDccStatus(app); }
    });
    $(`#${app}-install`)?.addEventListener('click', () => openDccInstall(app));
    act('connect', async () => renderDcc(app, await dccRequest('POST', `/api/${app}/connect`)));
    act('disconnect', async () => renderDcc(app, await dccRequest('DELETE', `/api/${app}/connect`)));
    act('open', async () => {
        await dccRequest('POST', `/api/${app}/open`);
        // These applications take a while to start: watch for the bridge.
        for (let attempt = 0; attempt < 40; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 3000));
            await loadDccStatus(app);
            if (dccStatus[app]?.reachable) break;
        }
    });
}
for (const app of ['blender', ...Object.keys(DCC_APPS)]) {
    $(`#${app}-readonly`)?.addEventListener('change', async event => {
        const errorBox = $(`#${app}-error`);
        showBlenderError('', errorBox);
        const show = status => app === 'blender' ? renderBlender(status) : renderDcc(app, status);
        try { show(await dccRequest('POST', `/api/${app}/readonly`, { readOnly: event.target.checked })); }
        catch (error) { event.target.checked = !event.target.checked; showBlenderError(error.message, errorBox); }
    });
}
const loadAllDccStatus = () => Object.keys(DCC_APPS).forEach(loadDccStatus);
for (const app of Object.keys(DCC_APPS)) {
    $(`#${app}-sessions`)?.addEventListener('click', async event => {
        const button = event.target.closest('.dcc-session');
        if (!button) return;
        try { renderDcc(app, await dccRequest('POST', `/api/${app}/session`, { pid: Number(button.dataset.pid) })); }
        catch (error) { showBlenderError(error.message, $(`#${app}-error`)); loadDccStatus(app); }
    });
}
// While the MCP settings are on screen they follow the applications: opened,
// closed, another scene or another port, without pressing anything.
let dccRefreshing = false;
setInterval(async () => {
    if (dccRefreshing || window.document.hidden) return;
    const shown = id => !!$(`#${id}`)?.getClientRects().length;
    const apps = Object.keys(DCC_APPS).filter(app => shown(`${app}-link`));
    const blenderShown = shown('blender-status') && !blenderStarting;
    if (!apps.length && !blenderShown) return;
    dccRefreshing = true;
    try { await Promise.all([...apps.map(loadDccStatus), blenderShown ? loadBlenderStatus() : null]); }
    catch { /* the next pass tries again */ }
    finally { dccRefreshing = false; }
}, 3000);

function updateApiKeyInputs(status) {
    const savedLabel = (state.language === 'en') ? 'Saved' : 'Enregistrée';
    API_KEY_FIELDS.forEach(provider => {
        const input = $('#key-' + provider);
        if (!input) return;
        const info = status && status[provider];
        const set = !!(info && info.set);
        input.value = '';
        // When a key is already stored, hint that leaving the field empty keeps it.
        input.placeholder = set
            ? '••••••••••••'
            : input.dataset.defaultPlaceholder || input.placeholder;

        // Discreet green "saved" badge next to the label.
        const badge = $('#key-status-' + provider);
        if (badge) {
            badge.classList.toggle('set', set);
            badge.innerHTML = set
                ? `${savedLabel}${info.last4 ? ` <span class="key-last4">····${info.last4}</span>` : ''}`
                : '';
        }
    });
}

async function loadApiKeyStatus() {
    try {
        const res = await fetch('/api/keys');
        if (!res.ok) return;
        const data = await res.json();
        updateApiKeyInputs(data.keys || {});
    } catch { /* unavailable: the previous state is kept */ }
}

async function migrateLegacyApiKeys() {
    if (!legacyApiKeysForMigration || !Object.keys(legacyApiKeysForMigration).length) return;
    try {
        const res = await fetch('/api/keys', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ keys: legacyApiKeysForMigration })
        });
        if (res.ok) {
            legacyApiKeysForMigration = null;
            state.config.keys = { openai: '', anthropic: '', google: '', grok: '', mistral: '', moonshot: '' };
            saveState();
            const data = await res.json();
            updateApiKeyInputs(data.keys || {});
        }
    } catch { /* unavailable: the previous state is kept */ }
}

async function refreshSecureSettings() {
    await migrateLegacyApiKeys();
    await loadApiKeyStatus();
}

let personalMcpServers = [];
// Brand marks shown next to the servers we have a preset for.
const MCP_LOGOS = { blender: 'image/blender.png', houdini: 'image/houdini.png', maya: 'image/maya.png', opale: 'image/opale.png' };
function mcpId(value) {
    return String(value || 'mcp').toLowerCase().trim().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'mcp';
}
function mcpUniqueId(value) {
    const base = mcpId(value);
    let id = base;
    for (let n = 2; personalMcpServers.some(server => server.id === id); n++) id = base.slice(0, 76) + '-' + n;
    return id;
}
function mcpEscape(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}
function mcpLogo(server) {
    const program = String(server.command || '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
    const key = Object.keys(MCP_LOGOS).find(name => server.id === name || program === `${name}-mcp`);
    return key ? `<img class="mcp-server-logo" src="${MCP_LOGOS[key]}" alt="" width="22" height="22">` : '';
}
// Arguments are typed on one line; quotes keep an argument with spaces whole.
function mcpSplitArgs(text) {
    const args = [];
    let current = '', quote = '', started = false;
    for (const ch of String(text || '')) {
        if (quote) { if (ch === quote) quote = ''; else current += ch; }
        else if (ch === '"' || ch === "'") { quote = ch; started = true; }
        else if (/\s/.test(ch)) { if (started || current) args.push(current); current = ''; started = false; }
        else current += ch;
    }
    if (started || current) args.push(current);
    return args;
}
function mcpJoinArgs(args) {
    return (Array.isArray(args) ? args : []).map(arg => (arg === '' || /[\s"']/.test(arg)) ? (arg.includes('"') ? `'${arg}'` : `"${arg}"`) : arg).join(' ');
}
// One NAME=value per line. A saved value is never sent back by the server: its
// name comes alone, and leaving it empty keeps what is stored.
function mcpEnvText(env) {
    return Object.entries(env || {}).map(([name, value]) => `${name}=${value}`).join('\n');
}
function mcpParseEnv(text) {
    const env = {};
    for (const line of String(text || '').split(/\r?\n/)) {
        const at = line.indexOf('=');
        const name = (at < 0 ? line : line.slice(0, at)).trim();
        if (name) env[name] = at < 0 ? '' : line.slice(at + 1).trim();
    }
    return env;
}
function mcpIsStdio(seed) {
    const declared = String(seed.transport || seed.type || '').toLowerCase();
    return declared ? declared === 'stdio' : !!seed.command && !seed.endpoint && !seed.url;
}
function newPersonalMcp(seed = {}) {
    const stdio = mcpIsStdio(seed);
    return {
        id: seed.id || mcpUniqueId(seed.name || 'mcp-' + (personalMcpServers.length + 1)),
        name: seed.name || 'Nouveau MCP',
        transport: stdio ? 'stdio' : 'http',
        endpoint: seed.endpoint || seed.url || '',
        command: typeof seed.command === 'string' ? seed.command : '',
        args: Array.isArray(seed.args) ? seed.args.map(String) : [],
        env: seed.env && typeof seed.env === 'object' && !Array.isArray(seed.env) ? Object.fromEntries(Object.entries(seed.env).map(([name, value]) => [name, String(value == null ? '' : value)])) : {},
        envConfigured: Array.isArray(seed.envConfigured) ? seed.envConfigured : [],
        enabled: seed.enabled !== false,
        token: '',
        tokenConfigured: !!seed.tokenConfigured,
        oauthConnected: !!seed.oauthConnected,
        oauthClientId: typeof seed.oauthClientId === 'string' ? seed.oauthClientId : '',
        allow: Array.isArray(seed.allow) ? seed.allow : [],
        deny: Array.isArray(seed.deny) ? seed.deny : [],
        test: null
    };
}
// What is sent to the server: the settings, without the card's display state.
function mcpPayload(server) {
    const common = { id: server.id, name: server.name, enabled: server.enabled, allow: server.allow, deny: server.deny };
    return server.transport === 'stdio'
        ? { ...common, transport: 'stdio', command: server.command, args: server.args, env: server.env }
        : { ...common, transport: 'http', endpoint: server.endpoint, token: server.token, ...(server.oauthClientId ? { oauthClientId: server.oauthClientId } : {}) };
}
function mcpShowTest(card, test) {
    const status = card.querySelector('.mcp-test-status');
    if (!status) return;
    status.dataset.state = test ? test.state : '';
    status.textContent = test ? test.text : '';
    status.title = (test && test.detail) || '';
}
async function testPersonalMcp(server, card) {
    const button = card.querySelector('.mcp-test');
    server.test = { state: 'running', text: uiText('Connexion au serveur…') };
    mcpShowTest(card, server.test);
    if (button) button.disabled = true;
    try {
        const res = await fetch('/api/mcp/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ server: mcpPayload(server) }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw Object.assign(new Error(data.error || uiText('Le serveur MCP ne répond pas.')), { authRequired: !!data.authRequired });
        const count = `${data.count} outil${data.count > 1 ? 's' : ''} disponible${data.count > 1 ? 's' : ''}`;
        const target = data.target;
        server.test = !target || target.reachable
            ? { state: 'ok', text: `Connecté — ${count}${target ? ` · ${target.label} détecté sur le port ${target.port}` : ''}` }
            : { state: 'warn', text: `Serveur prêt (${count}), mais ${target.label} ne répond pas sur le port ${target.port} : ouvrez ${target.label} et démarrez le serveur de son add-on MCP.` };
        server.test.detail = [data.serverName && `${data.serverName} ${data.serverVersion || ''}`.trim(), data.executable].filter(Boolean).join('\n');
    } catch (error) {
        server.test = { state: error.authRequired ? 'warn' : 'error', text: error.message || uiText('Le serveur MCP ne répond pas.') };
    }
    // The list may have been redrawn while the request was running.
    const current = document.querySelector(`.mcp-server-card[data-mcp-index="${personalMcpServers.indexOf(server)}"]`);
    if (current) {
        mcpShowTest(current, server.test);
        const currentButton = current.querySelector('.mcp-test');
        if (currentButton) currentButton.disabled = false;
    }
}
function renderPersonalMcpServers() {
    const list = $('#mcp-personal-list');
    if (!list) return;
    if (!personalMcpServers.length) {
        list.innerHTML = '<div class="settings-status-row"><span>Aucun serveur personnel</span><strong>Prêt à ajouter</strong></div>';
        return;
    }
    list.innerHTML = personalMcpServers.map((server, index) => {
        const stdio = server.transport === 'stdio';
        const connection = stdio
            ? uiTemplate(`<div class="mcp-server-grid">
                <div class="form-group"><label>Commande</label><input class="mcp-command" value="${mcpEscape(server.command)}" placeholder="blender-mcp, npx, uvx ou chemin complet du programme" spellcheck="false"></div>
                <div class="form-group"><label>Arguments <span class="form-hint">(optionnel)</span></label><input class="mcp-args" value="${mcpEscape(mcpJoinArgs(server.args))}" placeholder="-y @exemple/serveur-mcp" spellcheck="false"></div>
            </div>`)
            : uiTemplate(`<div class="form-group"><label>URL MCP</label><input class="mcp-endpoint" type="url" value="${mcpEscape(server.endpoint)}" placeholder="https://mcp.exemple.com/mcp ou http://127.0.0.1:8000/mcp" spellcheck="false"></div>
            <div class="form-group"><label>Jeton Bearer <span class="form-hint">(optionnel${server.tokenConfigured ? ', déjà enregistré' : ''})</span></label><input class="mcp-token" type="password" value="" placeholder="${server.tokenConfigured ? 'Laisser vide pour conserver le jeton' : 'Aucun jeton requis si le serveur n’en demande pas'}" autocomplete="new-password"></div>
            <div class="mcp-oauth-row"><span class="mcp-oauth-state" data-connected="${server.oauthConnected}">${server.oauthConnected ? 'Connecté via OAuth' : 'Compte non connecté (OAuth)'}</span>
                <button class="btn btn-ghost mcp-action-btn mcp-oauth" type="button">${server.oauthConnected ? 'Reconnecter' : 'Se connecter'}</button>
                ${server.oauthConnected ? '<button class="btn btn-ghost mcp-action-btn mcp-oauth-off" type="button">Déconnecter</button>' : ''}</div>`);
        const environment = stdio
            ? uiTemplate(`<div class="form-group mcp-env-group"><label>Variables d’environnement <span class="form-hint">(une par ligne, NOM=valeur${server.envConfigured.length ? ' ; une valeur vide conserve celle déjà enregistrée' : ''})</span></label><textarea class="mcp-env" rows="3" spellcheck="false" placeholder="BLENDER_MCP_PORT=9876">${mcpEscape(mcpEnvText(server.env))}</textarea></div>`)
            : '';
        return uiTemplate(`
        <article class="mcp-server-card" data-mcp-index="${index}">
            <div class="form-group settings-row-group">
                <div class="mcp-server-title">${mcpLogo(server)}<div class="settings-row-copy"><label>${mcpEscape(server.name || 'MCP personnel')}</label><p>${stdio ? 'Programme local (stdio), lancé par zaalis IDE' : 'Serveur Streamable HTTP personnel'}</p></div></div>
                <label class="zs-switch"><input class="mcp-enabled" type="checkbox" ${server.enabled ? 'checked' : ''}><span class="zs-slider"></span></label>
            </div>
            <div class="mcp-server-grid">
                <div class="form-group"><label>Nom</label><input class="mcp-name" value="${mcpEscape(server.name)}" maxlength="120"></div>
                <div class="form-group"><label>Connexion</label><div class="mcp-transport" role="group" aria-label="Type de connexion">
                    <button type="button" data-transport="stdio" aria-pressed="${stdio}">Programme local</button>
                    <button type="button" data-transport="http" aria-pressed="${!stdio}">URL (HTTP)</button>
                </div></div>
            </div>
            ${connection}
            <details class="form-group"><summary>Règles avancées</summary><div class="mcp-server-grid"><div class="form-group"><label>Autoriser (noms d’outils, séparés par virgules)</label><input class="mcp-allow" value="${mcpEscape(server.allow.join(', '))}"></div><div class="form-group"><label>Refuser</label><input class="mcp-deny" value="${mcpEscape(server.deny.join(', '))}"></div></div>${environment}${stdio ? '' : `<div class="form-group"><label>Client ID OAuth <span class="form-hint">(seulement si le serveur n’accepte pas l’enregistrement automatique)</span></label><input class="mcp-oauth-client" value="${mcpEscape(server.oauthClientId)}" spellcheck="false"></div>`}</details>
            <div class="mcp-server-actions">
                <button class="btn btn-ghost mcp-action-btn mcp-test" type="button">Tester la connexion</button>
                <button class="btn btn-ghost mcp-action-btn mcp-remove" type="button">Retirer ce serveur</button>
                <p class="mcp-test-status" role="status" aria-live="polite"></p>
            </div>
        </article>`);
    }).join('');
    list.querySelectorAll('.mcp-server-card').forEach(card => {
        const index = Number(card.dataset.mcpIndex);
        const server = personalMcpServers[index];
        const field = selector => card.querySelector(selector);
        const names = selector => field(selector).value.split(',').map(v => v.trim()).filter(Boolean);
        const sync = () => {
            server.name = field('.mcp-name').value.trim() || 'MCP personnel';
            server.enabled = field('.mcp-enabled').checked;
            server.allow = names('.mcp-allow');
            server.deny = names('.mcp-deny');
            if (server.transport === 'stdio') {
                server.command = field('.mcp-command').value.trim();
                server.args = mcpSplitArgs(field('.mcp-args').value);
                server.env = mcpParseEnv(field('.mcp-env').value);
            } else {
                server.endpoint = field('.mcp-endpoint').value.trim();
                server.token = field('.mcp-token').value.trim();
                server.oauthClientId = (field('.mcp-oauth-client')?.value || '').trim();
            }
            server.id = server.id || mcpUniqueId(server.name);
        };
        card.querySelectorAll('input, textarea').forEach(input => input.addEventListener('change', sync));
        card.querySelectorAll('.mcp-transport button').forEach(button => button.addEventListener('click', () => {
            if (button.dataset.transport === server.transport) return;
            sync();
            server.transport = button.dataset.transport;
            server.test = null;
            renderPersonalMcpServers();
        }));
        field('.mcp-test').addEventListener('click', () => { sync(); testPersonalMcp(server, card); });
        field('.mcp-remove').addEventListener('click', () => { personalMcpServers.splice(index, 1); renderPersonalMcpServers(); });
        field('.mcp-oauth')?.addEventListener('click', () => { sync(); window.ZaalisMcp?.connect(server); });
        field('.mcp-oauth-off')?.addEventListener('click', () => window.ZaalisMcp?.disconnect(server));
        mcpShowTest(card, server.test);
    });
}
function parseImportedMcpConfig(value) {
    const raw = value && typeof value === 'object' ? value : {};
    if (Array.isArray(raw)) return raw;
    if (Array.isArray(raw.servers)) return raw.servers;
    const named = raw.mcpServers && typeof raw.mcpServers === 'object' ? raw.mcpServers
        : (raw.servers && typeof raw.servers === 'object' ? raw.servers : null);
    if (named) return Object.entries(named).map(([name, config]) => ({ name, ...(config || {}) }));
    return [];
}
async function loadMcpSettings() {
    try {
        loadOpaleStatus();
        loadBlenderStatus();
        loadAllDccStatus();
        const mcpRes = await fetch('/api/mcp');
        if (mcpRes.ok) {
            const data = await mcpRes.json();
            personalMcpServers = [];
            for (const server of (Array.isArray(data.servers) ? data.servers : [])) personalMcpServers.push(newPersonalMcp(server));
            renderPersonalMcpServers();
        }
    } catch { /* unavailable: the previous state is kept */ }
}

$('#mcp-add-personal').addEventListener('click', () => { personalMcpServers.push(newPersonalMcp()); renderPersonalMcpServers(); });
$('#mcp-import-config').addEventListener('click', () => $('#mcp-config-file').click());
$('#mcp-config-file').addEventListener('change', async event => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
        const imported = parseImportedMcpConfig(JSON.parse(await file.text()));
        const usable = imported.filter(item => item && typeof item === 'object' && (item.url || item.endpoint || item.command));
        if (!usable.length) throw new Error(uiText('Aucun serveur importable'));
        for (const item of usable) personalMcpServers.push(newPersonalMcp({ ...item, id: mcpUniqueId(item.id || item.name) }));
        renderPersonalMcpServers();
        toast(`${usable.length} serveur MCP importé${usable.length > 1 ? 's' : ''}. Vérifiez-les, puis enregistrez.`);
    } catch {
        toast(uiText('Ce fichier ne contient aucun serveur MCP importable (une URL ou une commande par serveur).'), { icon: '!' });
    } finally { event.target.value = ''; }
});

API_KEY_FIELDS.forEach(provider => {
    const input = $('#key-' + provider);
    if (input) input.dataset.defaultPlaceholder = input.placeholder;
});

