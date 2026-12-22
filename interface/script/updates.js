// ==========================================================
//  AUTO-UPDATE LOGIC
// ==========================================================
let pendingUpdateUrl = null;
let downloadedUpdatePath = null;

async function checkForUpdates() {
    try {
        // Use server-side proxy to avoid CSP/CORS issues
        const res = await fetch('/api/check-update');
        if (!res.ok) return;
        const data = await res.json();

        const btn = document.getElementById('app-update-btn');
        const version = document.getElementById('app-version');
        if (version && data.currentVersion) version.textContent = `v${String(data.currentVersion).replace(/^v/i, '')}`;
        if (data.downloadUrl && data.updateAvailable) {
            pendingUpdateUrl = data.downloadUrl;
            if (btn) {
                btn.classList.remove('hidden');
                btn.classList.remove('version-label');
                btn.disabled = false;
                const label = btn.querySelector('span');
                if (label) {
                    label.dataset.i18n = 'update-btn';
                    label.textContent = uiText("Mise a jour disponible");
                }
                btn.onclick = () => {
                    const releaseNameEl = document.getElementById('update-release-name');
                    const progContainer = document.getElementById('update-progress-container');
                    const waiting = document.getElementById('update-waiting');
                    const statusText = document.getElementById('update-status-text');
                    const progressBar = document.getElementById('update-progress-bar');
                    const stepDownload = document.getElementById('update-step-download');
                    const stepInstall = document.getElementById('update-step-install');
                    if (releaseNameEl) releaseNameEl.textContent = data.name || data.tag_name;
                    if (progContainer) progContainer.classList.remove('hidden');
                    if (waiting) waiting.classList.add('hidden');
                    // Deja installe ce tag et la version n'a pas bouge : le fichier
                    // publie n'a pas ete compile a la version que le tag annonce.
                    // Sans ce message, la mise a jour se represente sans fin et
                    // semble echouer alors qu'elle a reussi.
                    if (statusText) statusText.textContent = data.tagMismatch
                        ? `Deja installe. Le fichier publie sous ${data.tag_name} contient la version ${data.currentVersion} : republiez un zaalis-setup.exe compile en ${String(data.tag_name || '').replace(/^v/i, '')}.`
                        : uiText("Pret a telecharger");
                    if (progressBar) progressBar.style.width = '0%';
                    if (stepDownload) {
                        stepDownload.classList.add('active');
                        stepDownload.classList.remove('done');
                    }
                    if (stepInstall) {
                        stepInstall.classList.remove('active', 'done');
                    }
                    downloadedUpdatePath = null;
                    if (confirmUpdateBtn) {
                        confirmUpdateBtn.disabled = false;
                        confirmUpdateBtn.textContent = "Telecharger";
                        confirmUpdateBtn.classList.remove('btn-warning');
                        confirmUpdateBtn.classList.add('btn-primary');
                        confirmUpdateBtn.onclick = null;
                    }
                    const cancelBtn = document.getElementById('cancel-update-btn');
                    if (cancelBtn) {
                        cancelBtn.disabled = false;
                        cancelBtn.textContent = uiText("Annuler");
                        cancelBtn.classList.remove('hidden');
                    }
                    $('#update-modal').classList.add('active');
                };
            }
        } else if (btn) {
            pendingUpdateUrl = null;
            btn.classList.add('hidden');
            btn.onclick = null;
        }
    } catch (err) {
        console.error("Update check failed:", err);
    }
}

// Update modal logic
const confirmUpdateBtn = document.getElementById('confirm-update-btn');
if (confirmUpdateBtn) {
    confirmUpdateBtn.addEventListener('click', async () => {
        if (!pendingUpdateUrl) return;
        if (downloadedUpdatePath) return;

        confirmUpdateBtn.disabled = true;
        const cancelBtn = document.getElementById('cancel-update-btn');
        if (cancelBtn) cancelBtn.disabled = true;
        const statusText = document.getElementById('update-status-text');
        const progressBar = document.getElementById('update-progress-bar');
        const progContainer = document.getElementById('update-progress-container');
        const waiting = document.getElementById('update-waiting');
        const stepDownload = document.getElementById('update-step-download');
        const stepInstall = document.getElementById('update-step-install');

        if (progContainer) progContainer.classList.remove('hidden');
        if (waiting) waiting.classList.add('hidden');
        if (progressBar) progressBar.style.width = '0%';
        if (stepDownload) stepDownload.classList.add('active');
        if (stepInstall) stepInstall.classList.remove('active');
        statusText.textContent = uiText("Telechargement en cours...");

        try {
            const res = await fetch('/api/update/download', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: pendingUpdateUrl })
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            if (data.error) throw new Error(data.error);

            const interval = setInterval(async () => {
                try {
                    const pRes = await fetch('/api/update/progress');
                    if (!pRes.ok) return;
                    const pData = await pRes.json();

                    if (pData.progress >= 0) {
                        progressBar.style.width = pData.progress + '%';
                        statusText.textContent = `Telechargement: ${pData.progress}%`;
                    }

                    if (pData.progress === 100) {
                        clearInterval(interval);
                        if (progContainer) progContainer.classList.remove('hidden');
                        if (waiting) waiting.classList.add('hidden');
                        progressBar.style.width = '100%';
                        // Sert de drapeau "deja telecharge" : le serveur retient
                        // le vrai chemin, l'UI n'a pas a le connaitre.
                        downloadedUpdatePath = pData.dest || data.dest || 'zaalis-update.exe';
                        if (stepDownload) {
                            stepDownload.classList.remove('active');
                            stepDownload.classList.add('done');
                        }
                        if (stepInstall) stepInstall.classList.add('active');
                        statusText.textContent = uiText("Telechargement termine. L'IDE va se fermer, s'installer et redemarrer tout seul.");
                        // Un seul bouton orange : l'installation se fait en silence
                        // (aucun assistant) puis l'IDE se relance sur la nouvelle version.
                        if (cancelBtn) cancelBtn.classList.add('hidden');
                        confirmUpdateBtn.disabled = false;
                        confirmUpdateBtn.classList.remove('btn-primary');
                        confirmUpdateBtn.classList.add('btn-warning');
                        confirmUpdateBtn.textContent = uiText("Installer et redemarrer");
                        confirmUpdateBtn.onclick = async () => {
                            confirmUpdateBtn.disabled = true;
                            confirmUpdateBtn.textContent = "Installation...";
                            statusText.textContent = uiText("Remplacement des fichiers en cours... l'IDE redemarre dans quelques secondes.");
                            try {
                                const iRes = await fetch('/api/update/install', { method: 'POST' });
                                // Le serveur se coupe juste apres avoir repondu : une
                                // reponse manquante n'est pas une erreur ici.
                                if (iRes.ok) return;
                                const iData = await iRes.json().catch(() => ({}));
                                throw new Error(iData.error || 'HTTP ' + iRes.status);
                            } catch (err) {
                                if (err && err.name === 'TypeError') return; // serveur deja arrete
                                statusText.textContent = uiText("Erreur: ") + err.message;
                                confirmUpdateBtn.disabled = false;
                                confirmUpdateBtn.textContent = uiText("Installer et redemarrer");
                            }
                        };
                    } else if (pData.progress < 0) {
                        clearInterval(interval);
                        statusText.textContent = pData.error || uiText("Erreur lors du telechargement.");
                        confirmUpdateBtn.disabled = false;
                        if (cancelBtn) cancelBtn.disabled = false;
                    }
                } catch (err) {
                    clearInterval(interval);
                    statusText.textContent = uiText("Erreur: ") + err.message;
                    confirmUpdateBtn.disabled = false;
                    if (cancelBtn) cancelBtn.disabled = false;
                }
            }, 500);

        } catch (err) {
            statusText.textContent = uiText("Erreur: ") + err.message;
            confirmUpdateBtn.disabled = false;
            if (cancelBtn) cancelBtn.disabled = false;
        }
    });
}

// Help / docs modal.
function renderHelp() {
    const list = $('#help-list'); if (!list) return;
    list.replaceChildren();
    (state.language === 'en' ? window.HELP_TOPICS_EN : window.HELP_TOPICS || []).forEach(t => {
        const det = document.createElement('details');
        det.className = 'help-item';
        const summary = document.createElement('summary');
        summary.textContent = t.q;
        const wrap = document.createElement('div');
        wrap.className = 'help-answer-wrap';
        const answer = document.createElement('div');
        answer.className = 'help-answer';
        answer.textContent = t.a;
        wrap.appendChild(answer);
        det.append(summary, wrap);
        summary.addEventListener('click', async event => {
            event.preventDefault();
            if (det.dataset.animating) return;
            const opening = !det.open;
            if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { det.open = opening; return; }
            det.dataset.animating = '1';
            if (opening) det.open = true;
            const height = wrap.scrollHeight;
            const animation = wrap.animate([
                { height: opening ? '0px' : `${height}px`, opacity: opening ? 0 : 1 },
                { height: opening ? `${height}px` : '0px', opacity: opening ? 1 : 0 }
            ], { duration: 240, easing: 'cubic-bezier(.22,1,.36,1)' });
            try { await animation.finished; } catch { /* unavailable: the previous state is kept */ }
            if (!opening) det.open = false;
            delete det.dataset.animating;
        });
        list.appendChild(det);
    });
}
const helpBtn = $('#help-btn');
if (helpBtn) helpBtn.addEventListener('click', () => { renderHelp(); $('#help-modal').classList.add('active'); });
const closeHelp = $('#close-help');
if (closeHelp) closeHelp.addEventListener('click', () => $('#help-modal').classList.remove('active'));
const helpModal = $('#help-modal');
if (helpModal) helpModal.addEventListener('click', e => { if (e.target.id === 'help-modal') helpModal.classList.remove('active'); });

const closeUpdate = $('#close-update-modal');
if (closeUpdate) closeUpdate.addEventListener('click', () => $('#update-modal').classList.remove('active'));
const cancelUpdate = $('#cancel-update-btn');
if (cancelUpdate) cancelUpdate.addEventListener('click', () => $('#update-modal').classList.remove('active'));
const updateModal = $('#update-modal');
if (updateModal) updateModal.addEventListener('click', e => { if (e.target.id === 'update-modal') updateModal.classList.remove('active'); });

