// ==========================================================
//  PROFILE
// ==========================================================
function initProfile() {
    $('#profile-pseudo').value = state.profile.pseudo;
    updateProfileUI();
}

// Persist the profile on the user's ACCOUNT (server-side), so the pseudo and
// photo are tied to the email and survive restarts / other machines.
function saveProfileToServer() {
    fetch('/api/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pseudo: state.profile.pseudo, photo: state.profile.photo || '' })
    }).catch(() => {});
}

// Apply the profile returned by the server (login / register / session check).
function applyServerProfile(profile) {
    if (profile && typeof profile === 'object') {
        if (profile.pseudo) state.profile.pseudo = profile.pseudo;
        state.profile.photo = profile.photo || '';
        saveState();
    }
    const pseudoInput = $('#profile-pseudo');
    if (pseudoInput) pseudoInput.value = state.profile.pseudo || '';
    updateProfileUI();
}

function updateProfileUI() {
    const lang = state.language || 'fr';
    const name = state.profile.pseudo || TRANSLATIONS[lang]['default-username'];
    const letter = name ? name.charAt(0).toUpperCase() : 'U';
    $('#profile-name').textContent = name;
    window.ZaalisWelcome?.render();
    const removePhoto = $('#remove-profile-photo');

    if (state.profile.photo) {
        $('#profile-avatar').innerHTML = `<img src="${state.profile.photo}" alt="">`;
        $('#profile-avatar-large').innerHTML = `<img src="${state.profile.photo}" alt="">`;
    } else {
        $('#profile-avatar').textContent = letter;
        $('#profile-avatar-large').textContent = letter;
    }
    if (removePhoto) removePhoto.classList.toggle('hidden', !state.profile.photo);
}

const sidebarProfileBtn = $('#sidebar-profile');
function toggleProfilePopup() {
    const open = $('#profile-popup').classList.toggle('open');
    sidebarProfileBtn.setAttribute('aria-expanded', String(open));
}
sidebarProfileBtn.addEventListener('click', e => {
    e.stopPropagation();
    toggleProfilePopup();
});
sidebarProfileBtn.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        toggleProfilePopup();
    }
});

// Clicks inside the popup must not bubble to the document handler (which closes it).
$('#profile-popup').addEventListener('click', e => e.stopPropagation());

// Click the avatar circle -> open the file explorer to pick a photo.
$('#profile-avatar-large').addEventListener('click', () => $('#profile-photo-input').click());
$('#profile-photo-input').addEventListener('change', e => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
        state.profile.photo = String(reader.result || '');
        saveState();
        updateProfileUI();
        saveProfileToServer();
    };
    reader.readAsDataURL(file);
    e.target.value = '';
});

const removeProfilePhoto = $('#remove-profile-photo');
if (removeProfilePhoto) removeProfilePhoto.addEventListener('click', () => {
    state.profile.photo = '';
    const photoInput = $('#profile-photo-input');
    if (photoInput) photoInput.value = '';
    saveState();
    updateProfileUI();
    saveProfileToServer();
});

$('#save-profile').addEventListener('click', () => {
    state.profile.pseudo = $('#profile-pseudo').value.trim() || uiText('Utilisateur');
    saveState();
    updateProfileUI();
    $('#profile-popup').classList.remove('open');
    $('#sidebar-profile')?.setAttribute('aria-expanded', 'false');
    saveProfileToServer();
});

// MODEL SUB-SELECTOR — moved to top (before INIT)

// ==========================================================
//  AUTHENTICATION (mandatory login at startup)
// ==========================================================
function showAuthError(msg) {
    $('#auth-notice')?.classList.remove('show');
    const el = $('#auth-error');
    el.textContent = msg;
    el.classList.add('show');
}
function showAuthNotice(msg) {
    $('#auth-error').classList.remove('show');
    const el = $('#auth-notice');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
}
function hideAuthError() {
    $('#auth-error').classList.remove('show');
    $('#auth-notice')?.classList.remove('show');
    $$('#auth-overlay [aria-invalid="true"]').forEach(input => input.removeAttribute('aria-invalid'));
}
// Same rule as the server: 8 characters, a letter and a digit.
function authPasswordProblem(password) {
    if (password.length < 8) return uiText('Le mot de passe doit contenir au moins 8 caractères.');
    if (!/[A-Za-zÀ-ÿ]/.test(password) || !/\d/.test(password)) return uiText('Le mot de passe doit contenir au moins une lettre et un chiffre.');
    return '';
}
function authInvalid(input, message) {
    input.setAttribute('aria-invalid', 'true');
    input.focus();
    showAuthError(message);
}
function showAuthForm(id) {
    hideAuthError();
    ['login-form', 'register-form', 'forgot-form'].forEach(form => $('#' + form)?.classList.toggle('hidden', form !== id));
    $(`#${id} input`)?.focus();
}
async function withBusyButton(form, task) {
    const button = form.querySelector('.auth-submit');
    button.disabled = true;
    try { await task(); } finally { button.disabled = false; }
}

function showApp(email) {
    $('#auth-overlay').classList.add('hidden');
    $('#app').style.display = '';
    if (email) {
        const emailEl = $('#profile-email');
        if (emailEl) emailEl.textContent = email;
    }
    // Opale is linked by default: let it know the IDE is there.
    if (typeof loadOpaleStatus === 'function') loadOpaleStatus();
}
function showAuthOverlay() {
    $('#auth-overlay').classList.remove('hidden');
    $('#app').style.display = 'none';
    // Wipe any in-memory chats so they can't be seen before re-login.
    state.conversations = [];
    state.currentConvId = null;
    state.chatHistory = [];
    resetContextMeasure();
    state.agentConversations = [];
    state.currentAgentConvId = null;
    $('#chat-messages').innerHTML = '';
    renderHistory();
    updateTokenMeter();
}

// Reopen the last project once the user is authenticated.
function openSavedProject() {
    const query = new URLSearchParams(location.search);
    if (query.get('surface') === 'editor' && query.has('root')) {
        history.replaceState(null, '', '/?surface=editor');
        return applyEditorRequest(query);
    }
    if (state.projectRoot) return openProject(state.projectRoot, false, { preserveConversation: true, atLaunch: true });
}

async function applyEditorRequest(query) {
    const root = query.get('root');
    if (normalizeProjectPath(root) !== normalizeProjectPath(state.projectRoot) &&
        Object.values(state.openFiles).some(file => file.unsaved) &&
        !confirm(uiText('Changer de projet et abandonner les modifications non enregistrées ?'))) return;
    if (!root) { if (state.projectRoot) clearProject(); return; }
    const file = query.get('file');
    if (await openProject(root, false) && file) {
        await window.openFile(file, file.split(/[\\/]/).pop());
    }
}

if (new URLSearchParams(location.search).get('surface') === 'editor') {
    window.chrome?.webview?.addEventListener('message', event => {
        if (typeof event.data !== 'string') return;
        window.ZaalisWorkspace?.safelyNavigate(() => applyEditorRequest(new URLSearchParams(event.data)));
    });
}

// All authenticated entry points use the same initialization. A guest load
// cannot cache a failed provider list and leave it missing after signing in.
let authenticatedInit = null;
function initializeAuthenticatedApp(data) {
    if (authenticatedInit) return authenticatedInit;
    authenticatedInit = (async () => {
        // One failing step is reported and the next ones still run: the account
        // is signed in, so an error here must not end on the login screen.
        const step = async (name, run) => {
            try { return await run(); } catch (error) { window.ZaalisReportError?.(`start_${name}`, error); }
        };
        await step('app', () => showApp(data.email));
        await step('profile', () => applyServerProfile(data.profile));
        await Promise.all([
            step('permissions', () => loadPermissionPreference()), step('hardware', () => loadSharedHardwareConfig()),
            step('chats', () => loadUserChats()), step('providers', () => loadCompatProviders())
        ]);
        await step('models', () => { migrateRetiredModelState(); restoreConfiguredModelSelection(); });
        window.ZaalisWorkspace?.refreshCapabilities(true);
        // Session resume: the last project, then (once it is open) conversations, files and tab.
        window.ZaalisSession?.prepare();
        const opening = openSavedProject();
        window.ZaalisSession?.resume(opening);
        syncOllamaModels(); setTimeout(syncOllamaModels, 3000);
        if (typeof loadGgufModels === 'function') loadGgufModels();
    })().finally(() => { authenticatedInit = null; });
    return authenticatedInit;
}

function setupAuth() {
    // Switch between the login, register and forgotten-password forms.
    $('#show-register').addEventListener('click', e => { e.preventDefault(); showAuthForm('register-form'); });
    $('#show-login').addEventListener('click', e => { e.preventDefault(); showAuthForm('login-form'); });
    $('#show-forgot')?.addEventListener('click', e => {
        e.preventDefault();
        const email = $('#login-email').value.trim();
        showAuthForm('forgot-form');
        if (email) $('#forgot-email').value = email;
    });
    $('#forgot-back')?.addEventListener('click', e => { e.preventDefault(); showAuthForm('login-form'); });

    // Forgotten password: the server opens a temporary page in this PC's
    // browser; if it cannot, it leaves a file to open on this PC.
    $('#forgot-form')?.addEventListener('submit', e => {
        e.preventDefault();
        hideAuthError();
        const input = $('#forgot-email'), email = input.value.trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return authInvalid(input, uiText('Adresse email invalide.'));
        withBusyButton($('#forgot-form'), async () => {
            try {
                const res = await fetch('/api/auth/password-reset/request', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, language: state.language })
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) return showAuthError(data.error || uiText('Ouverture impossible pour le moment.'));
                showAuthNotice(data.message);
                if (!data.opened && data.file) {
                    // The link stays on disk: only this PC's user can open it.
                    const file = Object.assign(document.createElement('code'), { textContent: data.file });
                    $('#auth-notice').append(document.createElement('br'), file);
                }
            } catch { showAuthError(uiText('Erreur de connexion au serveur.')); }
        });
    });

    // Login
    $('#login-form').addEventListener('submit', async e => {
        e.preventDefault();
        hideAuthError();
        const email = $('#login-email').value.trim();
        const password = $('#login-password').value;
        $('#login-password').value = ''; // avoid Chrome's "save password?" prompt
        try {
            const res = await fetch('/api/auth/login', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password })
            });
            const data = await res.json();
            if (!res.ok) return showAuthError(data.error || uiText('Connexion impossible.'));
            await initializeAuthenticatedApp(data);
        } catch { showAuthError(uiText('Erreur de connexion au serveur.')); }
    });

    // Register (password must be confirmed twice)
    $('#register-form').addEventListener('submit', async e => {
        e.preventDefault();
        hideAuthError();
        const firstName = $('#reg-firstname').value.trim();
        const lastName = $('#reg-lastname').value.trim();
        const email = $('#reg-email').value.trim();
        const password = $('#reg-password').value;
        const password2 = $('#reg-password2').value;
        const nameRule = /^\p{L}[\p{L}\p{M}' .-]{0,59}$/u;
        if (!nameRule.test(firstName)) return authInvalid($('#reg-firstname'), uiText('Indiquez votre prénom.'));
        if (!nameRule.test(lastName)) return authInvalid($('#reg-lastname'), uiText('Indiquez votre nom.'));
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return authInvalid($('#reg-email'), uiText('Adresse email invalide.'));
        const weak = authPasswordProblem(password);
        if (weak) return authInvalid($('#reg-password'), weak);
        if (password !== password2) return authInvalid($('#reg-password2'), uiText('Les deux mots de passe ne correspondent pas.'));
        // Clear the password fields so Chrome doesn't offer to save them.
        $('#reg-password').value = '';
        $('#reg-password2').value = '';
        try {
            const res = await fetch('/api/auth/register', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ firstName, lastName, email, password })
            });
            const data = await res.json();
            if (!res.ok) return showAuthError(data.error || uiText('Création de compte impossible.'));
            await initializeAuthenticatedApp(data);
        } catch { showAuthError(uiText('Erreur de connexion au serveur.')); }
    });

    // Logout
    const logoutBtn = $('#logout-btn');
    if (logoutBtn) logoutBtn.addEventListener('click', async () => {
        try { await fetch('/api/auth/logout', { method: 'POST' }); } catch { /* already gone: nothing left to undo */ }
        showAuthOverlay();
    });
}

// The local server may still be starting, or restarting after a stop: that is
// not a signed-out account, so ask again for a while before the login screen.
async function readSession(tries = 25) {
    for (let attempt = 1; ; attempt += 1) {
        try {
            const res = await fetch('/api/auth/me', { signal: AbortSignal.timeout(5000) });
            if (res.ok) return await res.json();
        } catch { /* not answering yet */ }
        if (attempt >= tries) return null;
        await new Promise(resolve => setTimeout(resolve, Math.min(200 * attempt, 1000)));
    }
}
async function checkAuthAndInit() {
    const data = await readSession();
    if (data && data.authenticated) {
        await initializeAuthenticatedApp(data);
        return true;
    }
    showAuthOverlay();
    if (!data) showAuthError(uiText('Le serveur local de zaalis ne répond pas. Fermez puis relancez l’IDE.'));
    return false;
}

