/* =====================================================================
   Fenêtre « Installer des modèles ».

   Tout est lu en direct : la liste des modèles (Hugging Face, ollama.com),
   leurs tailles réelles, la progression des téléchargements et les modèles
   présents sur la machine. Rien n'est écrit en dur.
   Chargé après main.js, dont il utilise les fonctions ($, state, showToast…).
   ===================================================================== */
(() => {
    const modal = $('#catalog-modal');
    const quantModal = $('#quant-modal');
    if (!modal) return;

    const T = (fr, en) => (state.language === 'en' ? en : fr);
    const locale = () => (state.language === 'en' ? 'en-US' : 'fr-FR');
    const ollamaUrl = () => state.config.ollamaUrl || 'http://127.0.0.1:11434';
    const baseName = (path) => String(path || '').split(/[\\/]/).pop();
    const fullName = (name) => (name && name.includes(':') ? name : `${name}:latest`);
    const modelStem = (file) => baseName(file).replace(/(-\d{5}-of-\d{5})?\.gguf$/i, '');

    let target = 'gguf';
    let tab = 'curated';
    const live = { gguf: {}, ollama: {} };
    let ggufFiles = [];                    // [{ name, size }]
    let ollama = { names: [], sizes: {}, error: '' };
    let memory = 0;                        // RAM of the machine that runs the models

    // ---------- small DOM and formatting helpers ----------
    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }
    function button(className, text, onClick) {
        const node = el('button', className, text);
        node.type = 'button';
        node.addEventListener('click', onClick);
        return node;
    }
    const number = (value, digits = 1) => value.toLocaleString(locale(), { maximumFractionDigits: digits });
    function bytes(value) {
        if (!value) return '';
        if (value >= 1e9) return `${number(value / 1e9)} ${T('Go', 'GB')}`;
        return `${number(value / 1e6, 0)} ${T('Mo', 'MB')}`;
    }
    const compact = (value) => new Intl.NumberFormat(locale(), { notation: 'compact', maximumFractionDigits: 1 }).format(value || 0);
    const relative = () => new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' });
    function since(date) {
        const time = Date.parse(date);
        if (!time) return '';
        const days = Math.round((time - Date.now()) / 86400000);
        if (days > -1) return relative().format(0, 'day');
        if (days > -31) return relative().format(days, 'day');
        if (days > -365) return relative().format(Math.round(days / 30), 'month');
        return relative().format(Math.round(days / 365), 'year');
    }
    // ollama.com writes "2 weeks ago": shown in the interface language.
    function ollamaSince(text) {
        const match = String(text || '').match(/(\d+)\s+(minute|hour|day|week|month|year)s?\s+ago/i);
        if (match) return relative().format(-Number(match[1]), match[2].toLowerCase());
        if (/yesterday/i.test(text)) return relative().format(-1, 'day');
        return text || '';
    }
    const tooHeavy = (size) => memory > 0 && size > memory * 0.8;

    // ---------- what is installed ----------
    function ggufMatches(spec) {
        if (spec.file) {
            const wanted = baseName(spec.file).toLowerCase();
            // Two repositories may use one file name: the origin decides when it is known.
            return ggufFiles.filter((f) => (spec.repo && f.repo ? f.repo === spec.repo && baseName(f.file).toLowerCase() === wanted : f.name.toLowerCase() === wanted));
        }
        const stem = String(spec.stem || '').toLowerCase();
        if (!stem) return [];
        return ggufFiles.filter((f) => {
            if (spec.repo && f.repo) return f.repo === spec.repo;
            const name = f.name.toLowerCase();
            return name.startsWith(stem) && /^[-._](ud[-_])?((qat[-_])?i?q\d|tq\d|bf16|fp16|f16|f32|gguf|\d{5}-of-)/.test(name.slice(stem.length));
        });
    }
    function ollamaMatches(name) {
        const wanted = String(name || '').toLowerCase();
        return ollama.names.filter((n) => {
            const installed = n.toLowerCase();
            return installed === wanted || installed === fullName(wanted) || (!wanted.includes(':') && installed.startsWith(`${wanted}:`));
        });
    }
    function quantLabel(file) {
        const match = modelStem(file).match(/((?:QAT[-_])?(?:IQ\d[A-Z0-9_]*|Q\d(?:_[A-Z0-9]+)*|BF16|F16))$/i);
        return match ? match[1].toUpperCase() : '';
    }

    async function refreshInstalledLists() {
        const before = JSON.stringify([ggufFiles, ollama]);
        const jobs = [fetch('/api/gguf-models').then((r) => (r.ok ? r.json() : null)).then((data) => {
            if (data) ggufFiles = data.models || [];
        }).catch(() => {})];
        if (target === 'ollama') {
            jobs.push(fetch(`/api/ollama-models?url=${encodeURIComponent(ollamaUrl())}`)
                .then(async (r) => {
                    const data = await r.json();
                    if (!r.ok || data.offline) throw new Error(data.error || `HTTP ${r.status}`);
                    ollama = { names: (data.models || []).map(fullName), sizes: data.sizes || {}, error: '' };
                    _installedModels = new Set(ollama.names);
                })
                .catch((error) => { ollama = { names: [], sizes: {}, error: error.message || String(error) }; }));
        }
        await Promise.all(jobs);
        if (JSON.stringify([ggufFiles, ollama]) === before) return false;
        // The model menus elsewhere in the app follow the same lists.
        const known = (state.config.ggufModels || []).join('|');
        if (known !== ggufFiles.map((f) => f.name).join('|')) await loadGgufModels();
        if (target === 'ollama' && !ollama.error) syncOllamaModels();
        return true;
    }

    // ---------- live catalogue ----------
    async function loadLive(kind, force = false) {
        const entry = live[kind];
        if (entry.loading) return entry.loading;
        entry.loading = (async () => {
            try {
                const res = await fetch(`/api/catalog/${kind}${force ? '?refresh=1' : ''}`);
                const data = await res.json().catch(() => ({}));
                if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
                entry.data = data;
                entry.error = '';
                if (data.memory) memory = data.memory;
            } catch (error) {
                entry.error = error.message || String(error);
            }
        })();
        renderStatus();
        await entry.loading;
        entry.loading = null;
        if (target === kind && tab === 'curated') renderCurated();
        renderStatus();
    }

    function renderStatus() {
        const box = $('#catalog-status');
        if (!box) return;
        box.replaceChildren();
        const line = (kind, text) => {
            const row = el('div', `catalog-status-line is-${kind}`);
            row.append(el('span', 'catalog-dot'), el('span', 'catalog-status-text', text));
            box.append(row);
            return row;
        };
        if (target === 'ollama' && ollama.error) {
            line('error', T('Ollama ne répond pas : lance-le pour installer ou voir tes modèles.', 'Ollama is not responding: start it to install or list your models.'))
                .append(button('catalog-status-action', T('Réessayer', 'Retry'), async () => { await refreshInstalledLists(); render(); }));
        }
        if (tab === 'installed') {
            line('ok', T('Modèles présents sur cette machine, suivis en direct.', 'Models on this machine, tracked live.'));
            return;
        }
        const site = tab === 'hf' || target === 'gguf' ? 'Hugging Face' : 'ollama.com';
        const action = (row) => row.append(button('catalog-status-action', T('Actualiser', 'Refresh'), () => {
            if (tab === 'hf') applySearch();
            else loadLive(target, true);
        }));
        if (tab === 'hf') { action(line('ok', T(`En direct de ${site}`, `Live from ${site}`))); return; }
        const entry = live[target];
        const time = entry.data?.fetchedAt ? new Date(entry.data.fetchedAt).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) : '';
        if (entry.loading) line('busy', T(`Lecture de ${site}…`, `Reading ${site}…`));
        else if (entry.data?.stale || (entry.error && entry.data)) action(line('warn', T(`${site} injoignable : liste de ${time}.`, `${site} unreachable: list from ${time}.`)));
        else if (entry.error) action(line('error', T(`Impossible de joindre ${site} : ${entry.error}`, `Cannot reach ${site}: ${entry.error}`)));
        else if (entry.data) action(line('ok', T(`En direct de ${site} · actualisé à ${time}`, `Live from ${site} · updated at ${time}`)));
    }

    // ---------- downloads ----------
    const downloads = new Map();

    function upsert(key, patch) {
        const entry = { ...downloads.get(key), ...patch, key };
        downloads.set(key, entry);
        paintDownloads();
        return entry;
    }
    function measure(key, completed, total) {
        const entry = downloads.get(key);
        if (!entry) return;
        const now = performance.now();
        let { rate = 0, sampleAt, sampleBytes } = entry;
        if (sampleAt === undefined) { sampleAt = now; sampleBytes = completed; }
        else if (now - sampleAt >= 900) {
            const current = Math.max(0, completed - sampleBytes) / ((now - sampleAt) / 1000);
            rate = rate ? rate * 0.6 + current * 0.4 : current;
            sampleAt = now; sampleBytes = completed;
        }
        upsert(key, { completed, total, rate, sampleAt, sampleBytes });
    }
    const percent = (entry) => (entry.total ? Math.min(100, Math.floor((entry.completed || 0) / entry.total * 100)) : 0);
    function describe(entry) {
        if (entry.state === 'done') return T('Installé ✓', 'Installed ✓');
        if (entry.state === 'error') return `${T('Erreur', 'Error')} : ${entry.error}`;
        if (entry.note === 'verify') return T('Vérification du fichier…', 'Checking the file…');
        if (entry.note === 'retry') return T('Connexion perdue : nouvel essai, le téléchargement reprendra où il en est…', 'Connection lost: retrying, the download will resume where it stopped…');
        if (!entry.total) return entry.status || T('Démarrage…', 'Starting…');
        const parts = [`${percent(entry)} %`, `${bytes(entry.completed) || `0 ${T('Mo', 'MB')}`} / ${bytes(entry.total)}`];
        if (entry.rate > 1000) {
            parts.push(`${bytes(entry.rate)}/s`);
            const seconds = Math.ceil((entry.total - entry.completed) / entry.rate);
            if (seconds > 0 && seconds < 86400) {
                parts.push(seconds >= 3600 ? `${Math.floor(seconds / 3600)} h ${Math.round(seconds % 3600 / 60)} min`
                    : seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`);
            }
        }
        return parts.join(' · ');
    }

    async function cancelDownload(key) {
        const entry = downloads.get(key);
        if (!entry) return;
        if (entry.state !== 'active') { downloads.delete(key); paintDownloads(); return; }
        upsert(key, { canceling: true });
        if (entry.controller) entry.controller.abort();
        else if (entry.id) {
            await fetch('/api/gguf-pull-cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: entry.id }) }).catch(() => {});
            pollPulls();
        }
    }

    async function finishDownload(key) {
        upsert(key, { state: 'done', completed: downloads.get(key)?.total || 0 });
        await refreshInstalledLists();
        render();
        setTimeout(() => { if (downloads.get(key)?.state === 'done') { downloads.delete(key); paintDownloads(); } }, 4000);
    }

    async function startGguf(repo, file) {
        const key = `gguf:${baseName(file)}`;
        if (downloads.get(key)?.state === 'active') return;
        downloads.delete(key);
        upsert(key, { target: 'gguf', repo, file: baseName(file), label: modelStem(file), state: 'active', completed: 0, total: 0 });
        try {
            const res = await fetch(`/api/gguf-pull?repo=${encodeURIComponent(repo)}&file=${encodeURIComponent(file)}`);
            if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
            // The server owns the download: only its identifier is needed here.
            const reader = res.body.getReader();
            const { value } = await reader.read();
            reader.cancel().catch(() => {});
            const first = JSON.parse(new TextDecoder().decode(value).split('\n')[0]);
            if (!first.id) throw new Error(first.error || 'download failed');
            if (first.name && first.name !== baseName(file)) { downloads.delete(key); paintDownloads(); }
            else upsert(key, { id: first.id });
        } catch (error) {
            upsert(key, { state: 'error', error: error.message || String(error) });
        }
        pollPulls();
    }

    let polling = false;
    async function pollPulls() {
        if (polling) return;
        polling = true;
        try {
            const res = await fetch('/api/gguf-pulls');
            if (!res.ok) return;
            const { tasks = [] } = await res.json();
            for (const task of tasks) {
                const key = `gguf:${task.name}`;
                const entry = downloads.get(key);
                if (task.status === 'downloading' || task.status === 'queued') {
                    if (!entry || entry.state !== 'active' || entry.id !== task.id) {
                        upsert(key, { id: task.id, target: 'gguf', repo: task.repo, file: task.name, label: modelStem(task.name), state: 'active', completed: task.completed, total: task.total });
                    }
                    if (downloads.get(key).note !== task.note) upsert(key, { note: task.note });
                    measure(key, task.completed, task.total);
                } else if (entry?.state === 'active' && entry.id === task.id) {
                    if (task.status === 'success') finishDownload(key);
                    else if (task.status === 'canceled') { downloads.delete(key); paintDownloads(); }
                    else upsert(key, { state: 'error', error: task.error || 'download failed' });
                }
            }
            // A download the server no longer knows (restart) cannot progress any more.
            const ids = new Set(tasks.map((task) => task.id));
            for (const [key, entry] of downloads) {
                if (entry.target === 'gguf' && entry.state === 'active' && entry.id && !ids.has(entry.id)) {
                    upsert(key, { state: 'error', error: T('Téléchargement interrompu.', 'Download interrupted.') });
                }
            }
        } catch { /* server busy: next poll */
        } finally {
            polling = false;
        }
    }

    async function startOllama(name) {
        const key = `ollama:${name}`;
        if (downloads.get(key)?.state === 'active') return;
        downloads.delete(key);
        await refreshInstalledLists();
        if (ollama.error) {
            upsert(key, { target: 'ollama', name, label: name, state: 'error', error: T('Ollama ne répond pas. Lance-le puis réessaie.', 'Ollama is not responding. Start it and try again.') });
            renderStatus();
            return;
        }
        const controller = new AbortController();
        upsert(key, { target: 'ollama', name, label: name, state: 'active', completed: 0, total: 0, controller });
        try {
            const res = await fetch(`/api/ollama-pull?name=${encodeURIComponent(name)}&url=${encodeURIComponent(ollamaUrl())}`, { signal: controller.signal });
            if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            const layers = new Map();
            let buffer = '', success = false;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop();
                for (const line of lines) {
                    if (!line.trim()) continue;
                    let event; try { event = JSON.parse(line); } catch { continue; }
                    if (event.error) throw new Error(event.error);
                    if (event.status === 'success') success = true;
                    // Ollama reports each layer separately: the bar shows their sum.
                    if (event.total && event.digest) {
                        layers.set(event.digest, [event.completed || 0, event.total]);
                        const sums = [...layers.values()].reduce((a, [c, t]) => [a[0] + c, a[1] + t], [0, 0]);
                        measure(key, sums[0], sums[1]);
                    } else if (event.status) {
                        upsert(key, { status: event.status });
                    }
                }
            }
            if (!success) throw new Error(T('Téléchargement interrompu.', 'Download interrupted.'));
            addOllamaModel(name);
            _installedModels.add(fullName(name));
            await finishDownload(key);
        } catch (error) {
            if (controller.signal.aborted) { downloads.delete(key); paintDownloads(); }
            else upsert(key, { state: 'error', error: error.message || String(error) });
        }
    }

    function progressRow(className, withName) {
        const row = el('div', className);
        const head = el('div', 'dl-head');
        if (withName) head.append(el('span', 'dl-name'));
        head.append(el('span', 'dl-text'), button('dl-cancel', '×', () => cancelDownload(row.dataset.key)));
        const bar = el('div', 'pbar');
        bar.append(el('div', 'pfill'));
        row.append(head, bar);
        return row;
    }
    function fillRow(row, entry) {
        row.dataset.key = entry.key;
        row.classList.toggle('is-error', entry.state === 'error');
        row.classList.toggle('is-done', entry.state === 'done');
        row.classList.toggle('is-waiting', entry.state === 'active' && !entry.total);
        const name = row.querySelector('.dl-name');
        if (name) { name.textContent = entry.label; name.title = entry.label; }
        row.querySelector('.dl-text').textContent = describe(entry);
        row.querySelector('.pfill').style.width = `${entry.state === 'done' ? 100 : percent(entry)}%`;
        const cancel = row.querySelector('.dl-cancel');
        cancel.disabled = Boolean(entry.canceling);
        cancel.title = entry.state === 'active' ? T('Annuler le téléchargement', 'Cancel download') : T('Fermer', 'Dismiss');
        cancel.setAttribute('aria-label', cancel.title);
    }

    function paintDownloads() {
        const strip = $('#catalog-downloads');
        if (strip) {
            strip.classList.toggle('hidden', !downloads.size);
            const rows = new Map([...strip.children].map((row) => [row.dataset.key, row]));
            for (const entry of downloads.values()) {
                let row = rows.get(entry.key);
                if (!row) { row = progressRow('dl-row', true); strip.append(row); }
                fillRow(row, entry);
                rows.delete(entry.key);
            }
            rows.forEach((row) => row.remove());
        }
        modal.querySelectorAll('.cat-card').forEach(paintCard);
    }

    // ---------- cards ----------
    function downloadFor(spec) {
        for (const entry of downloads.values()) {
            if (entry.target !== spec.target) continue;
            if (spec.target === 'gguf') {
                if (spec.file ? baseName(spec.file) === entry.file : spec.repo && spec.repo === entry.repo) return entry;
            } else if (entry.name === spec.name || entry.name.startsWith(`${spec.name}:`)) return entry;
        }
        return null;
    }

    function paintCard(card) {
        const spec = card.spec;
        if (!spec) return;
        const entry = downloadFor(spec);
        const installed = spec.target === 'gguf' ? ggufMatches(spec) : ollamaMatches(spec.name);
        let progress = card.querySelector('.cat-dlrow');
        if (entry) {
            if (!progress) { progress = progressRow('cat-dlrow', false); card.append(progress); }
            fillRow(progress, entry);
        } else progress?.remove();

        const signature = `${entry?.state || ''}|${installed.map((i) => i.name || i).join(',')}|${state.language}`;
        if (card.dataset.signature === signature) return;
        card.dataset.signature = signature;
        const actions = card.querySelector('.cat-actions');
        actions.replaceChildren();
        card.classList.toggle('is-installed', installed.length > 0);
        if (entry?.state === 'active') return;

        if (!installed.length) {
            actions.append(button('cat-install', T('Installer', 'Install'), () => install(spec)));
            return;
        }
        const names = installed.map((item) => (spec.target === 'gguf' ? quantLabel(item.name) : item.split(':')[1])).filter(Boolean);
        actions.append(el('span', 'cat-installed', `✓ ${T('Installé', 'Installed')}${names.length && !spec.local ? ` · ${names.slice(0, 3).join(', ')}` : ''}`));
        if (!spec.local && (spec.target === 'gguf' ? spec.repo : true)) {
            actions.append(button('cat-more', T('Autre version', 'Other version'), () => openVersions(spec)));
        }
        if (installed.length === 1 && (spec.local || spec.file || !spec.repo || spec.target === 'gguf')) {
            const item = spec.target === 'gguf' ? installed[0].name : installed[0];
            actions.append(button('cat-uninstall', T('Désinstaller', 'Uninstall'), () => uninstall(spec.target, item)));
        }
    }

    function install(spec) {
        if (spec.target === 'gguf' && spec.file) { startGguf(spec.repo, spec.file); return; }
        openVersions(spec);
    }

    function card(spec) {
        const node = el('div', 'cat-card');
        node.spec = spec;
        const top = el('div', 'cat-top');
        const name = el('span', 'cat-name', spec.title);
        name.title = spec.repo || spec.title;
        top.append(name, el('span', 'cat-size', spec.size || ''));
        node.append(top);
        if (spec.chips?.length) {
            const chips = el('div', 'cat-tags');
            spec.chips.forEach(([text, kind]) => chips.append(el('span', `cat-tag${kind ? ` ${kind}` : ''}`, text)));
            node.append(chips);
        }
        node.append(el('div', 'cat-desc', spec.desc || ''));
        if (spec.meta) node.append(el('div', 'cat-dl', spec.meta));
        if (spec.warn) node.append(el('div', 'cat-warn', spec.warn));
        node.append(el('div', 'cat-actions'));
        paintCard(node);
        return node;
    }

    async function uninstall(kind, name) {
        const ok = await customConfirm(name, {
            title: T('Supprimer ce modèle ?', 'Delete this model?'),
            okText: T('Supprimer', 'Delete'),
            danger: true,
        });
        if (!ok) return;
        try {
            const res = await fetch(kind === 'gguf' ? '/api/gguf-delete' : '/api/ollama-delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(kind === 'gguf' ? { name } : { name, url: ollamaUrl() }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
            if (kind === 'ollama') {
                _installedModels.delete(name);
                state.config.ollamaModels = (state.config.ollamaModels || []).filter((m) => fullName(m).toLowerCase() !== name.toLowerCase());
                saveState();
                renderOllamaModels();
                if (modelSelect.value === 'local') updateSubmodelDropdown();
                refreshOllamaAgentSelect();
            }
        } catch (error) {
            showToast(T('Suppression impossible', 'Delete failed'), error.message || String(error), { icon: '!' });
        }
        await refreshInstalledLists();
        render();
    }

    // ---------- versions (quantizations or Ollama sizes) ----------
    let versionRequest = 0;
    async function openVersions(spec) {
        const grid = $('#quant-grid');
        const request = ++versionRequest;
        $('#quant-title').textContent = `${T('Choisir une version', 'Choose a version')} — ${spec.title}`;
        grid.replaceChildren(el('div', 'catalog-empty', T('Chargement des versions…', 'Loading versions…')));
        quantModal.classList.add('active');
        const hugging = Boolean(spec.repo);
        const hint = quantModal.querySelector('.form-hint');
        if (hint) {
            hint.textContent = hugging
                ? T('Plus la version est élevée, meilleure est la qualité, mais plus elle est lourde.', 'Higher versions are better quality but heavier.')
                : T('Plus le modèle est grand, plus il est capable, mais plus il demande de mémoire.', 'Bigger models are more capable but need more memory.');
        }
        try {
            const res = await fetch(hugging
                ? `/api/hf-files?id=${encodeURIComponent(spec.repo)}`
                : `/api/catalog/ollama-tags?name=${encodeURIComponent(spec.name)}`);
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
            if (request !== versionRequest) return;
            let versions;
            if (hugging) {
                versions = (data.quants || []).map((q) => ({
                    label: q.quant, size: q.size, recommended: q.recommended,
                    note: q.files.length > 1 ? T(`${q.files.length} fichiers`, `${q.files.length} files`) : '',
                    installed: spec.target === 'gguf' ? ggufMatches({ repo: spec.repo, file: q.file }).length > 0 : ollamaMatches(`hf.co/${spec.repo}:${q.quant}`).length > 0,
                    start: () => (spec.target === 'gguf' ? startGguf(spec.repo, q.file) : startOllama(`hf.co/${spec.repo}:${q.quant}`)),
                }));
            } else {
                const all = data.tags || [];
                const sized = all.filter((t) => /^(e?\d+(\.\d+)?[bm]|\d+x\d+b)$/i.test(t.tag));
                versions = (sized.length ? sized : all.slice(0, 12)).map((t) => ({
                    label: t.tag, size: t.size, note: t.context ? `${t.context} ${T('de contexte', 'context')}` : '',
                    installed: ollamaMatches(`${spec.name}:${t.tag}`).length > 0,
                    start: () => startOllama(`${spec.name}:${t.tag}`),
                }));
            }
            if (!versions.length) throw new Error(T('Aucune version téléchargeable pour ce modèle.', 'No downloadable version for this model.'));
            grid.replaceChildren(...versions.map((version) => {
                const option = button(`quant-opt${version.recommended ? ' is-recommended' : ''}`, undefined, () => {
                    quantModal.classList.remove('active');
                    version.start();
                });
                const name = el('span', 'quant-q', version.label);
                if (version.recommended) name.append(el('em', 'quant-badge', T('Recommandé', 'Recommended')));
                const note = [version.installed ? T('✓ Installé', '✓ Installed') : '', tooHeavy(version.size) ? T('Trop lourd pour ce PC', 'Too large for this PC') : '', version.note].filter(Boolean).join(' · ');
                if (note) name.append(el('small', tooHeavy(version.size) ? 'quant-note is-warn' : 'quant-note', note));
                option.disabled = version.installed;
                option.append(name, el('span', 'quant-size', bytes(version.size)));
                return option;
            }));
        } catch (error) {
            if (request !== versionRequest) return;
            grid.replaceChildren(el('div', 'catalog-empty', `${T('Erreur', 'Error')} : ${error.message}`), button('cat-more', T('Réessayer', 'Retry'), () => openVersions(spec)));
        }
    }

    // ---------- "Populaires" ----------
    const query = () => ($('#catalog-search-input')?.value.trim().toLowerCase() || '');
    const section = (text) => el('div', 'cat-section-title cat-section', text);
    const CAPABILITY = { tools: ['outils', 'tools', 'code'], thinking: ['raisonnement', 'thinking', 'reasoning'], vision: ['vision', 'vision', 'vision'], audio: ['audio', 'audio', ''] };

    function ggufSpec(model) {
        const chips = [];
        if (model.params) chips.push([`${number(model.params / 1e9)} ${T('Md', 'B')}`, '']);
        if (model.quant) chips.push([model.quant, '']);
        if (/cod(e|er)|devstral/i.test(model.label)) chips.push(['code', 'code']);
        if (/think|reason|-r1/i.test(model.label)) chips.push([T('raisonnement', 'reasoning'), 'reasoning']);
        if (model.params && model.params <= 4.5e9) chips.push([T('léger', 'light'), 'light']);
        const context = model.context ? ` · ${T('contexte', 'context')} ${compact(model.context)}` : '';
        const updated = since(model.updated);
        return {
            target: 'gguf', repo: model.repo, stem: model.label, title: model.label, size: bytes(model.size), chips,
            desc: `${T('par', 'by')} ${model.author}${context}`,
            meta: `⬇ ${compact(model.downloads)} · ♥ ${compact(model.likes)}${updated ? ` · ${updated}` : ''}`,
            warn: tooHeavy(model.size) ? T('Trop lourd pour ce PC : choisis une version plus légère.', 'Too large for this PC: pick a smaller version.') : '',
        };
    }
    function ollamaSpec(model) {
        const chips = model.sizes.slice(0, 5).map((size) => [size, '']);
        model.capabilities.forEach((capability) => {
            const known = CAPABILITY[capability];
            if (known) chips.push([T(known[0], known[1]), known[2]]);
        });
        const updated = ollamaSince(model.updated);
        return {
            target: 'ollama', name: model.name, title: model.name, size: '', chips, desc: model.description,
            meta: `⬇ ${model.pulls}${updated ? ` · ${updated}` : ''}`,
        };
    }

    function renderCurated() {
        const grid = $('#catalog-grid');
        const entry = live[target];
        const data = entry.data;
        if (!data) {
            grid.replaceChildren(entry.error
                ? el('div', 'catalog-empty', T('La liste en direct est indisponible. L’onglet « Modèles installés » reste utilisable.', 'The live list is unavailable. The Installed tab still works.'))
                : el('div', 'catalog-empty', T('Chargement de la liste en direct…', 'Loading the live list…')));
            return;
        }
        const q = query();
        const matches = (...fields) => !q || fields.join(' ').toLowerCase().includes(q);
        const nodes = [];
        if (target === 'gguf') {
            const list = (data.models || []).filter((m) => matches(m.repo, m.label)).map((m) => card(ggufSpec(m)));
            if (list.length) nodes.push(section(T('Tendance en ce moment', 'Trending right now')), ...list);
        } else {
            const popular = (data.popular || []).filter((m) => matches(m.name, m.description));
            const shown = new Set((data.popular || []).map((m) => m.name));
            const newest = (data.newest || []).filter((m) => !shown.has(m.name) && matches(m.name, m.description));
            if (newest.length) nodes.push(section(T('Nouveautés', 'New')), ...newest.map((m) => card(ollamaSpec(m))));
            if (popular.length) nodes.push(section(T('Les plus téléchargés', 'Most downloaded')), ...popular.map((m) => card(ollamaSpec(m))));
        }
        if (!nodes.length) {
            const empty = el('div', 'catalog-empty', T('Aucun modèle dans cette liste.', 'No model in this list.'));
            const search = button('cat-more', T('Chercher sur Hugging Face', 'Search Hugging Face'), () => showTab('hf'));
            nodes.push(empty, search);
        }
        grid.replaceChildren(...nodes);
    }

    // ---------- installed ----------
    function renderInstalled() {
        const grid = $('#installed-grid');
        const q = query();
        const gguf = target === 'gguf';
        const items = (gguf ? ggufFiles.map((f) => ({ id: f.name, title: modelStem(f.name), size: f.size }))
            : ollama.names.map((n) => ({ id: n, title: n, size: ollama.sizes[n] || 0 })))
            .filter((item) => !q || item.title.toLowerCase().includes(q))
            .sort((a, b) => a.title.localeCompare(b.title));
        if (!items.length) {
            const text = q ? T('Aucun modèle installé ne correspond.', 'No installed model matches.')
                : gguf ? T('Aucun modèle GGUF installé.', 'No GGUF model installed.')
                    : ollama.error ? T('Ollama ne répond pas.', 'Ollama is not responding.') : T('Aucun modèle Ollama installé.', 'No Ollama model installed.');
            grid.replaceChildren(el('div', 'catalog-empty', text));
            return;
        }
        grid.replaceChildren(...items.map((item) => card({
            target, local: true, name: item.id, file: gguf ? item.id : '', title: item.title, size: bytes(item.size),
            desc: gguf ? T('Modèle GGUF sur cette machine.', 'GGUF model on this machine.') : T('Modèle Ollama sur cette machine.', 'Ollama model on this machine.'),
        })));
    }

    // ---------- Hugging Face search ----------
    const sizes = new Map();
    const sizeQueue = [];
    let sizeWorkers = 0;
    // Search results carry no file sizes: they are read one repository at a time.
    function loadSize(repo, node) {
        if (sizes.has(repo)) { if (sizes.get(repo)) node.textContent = sizes.get(repo); return; }
        sizeQueue.push([repo, node]);
        while (sizeWorkers < 3 && sizeQueue.length) {
            sizeWorkers++;
            (async () => {
                while (sizeQueue.length) {
                    const [id, label] = sizeQueue.shift();
                    if (!label.isConnected || !modal.classList.contains('active')) continue;
                    try {
                        const res = await fetch(`/api/hf-files?id=${encodeURIComponent(id)}`);
                        if (!res.ok) continue;
                        const quants = (await res.json()).quants || [];
                        const best = quants.find((q) => q.recommended);
                        sizes.set(id, best ? bytes(best.size) : '');
                        label.textContent = sizes.get(id);
                    } catch { /* size unknown: the row stays without it */ }
                }
                sizeWorkers--;
            })();
        }
    }

    async function fetchHf(q, sort, limit) {
        const res = await fetch(`/api/hf-search?q=${encodeURIComponent(q || '')}&sort=${sort}&limit=${limit}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
        return data.models || [];
    }
    function renderHfCards(grid, models) {
        if (!models.length) { grid.replaceChildren(el('div', 'catalog-empty', T('Aucun modèle trouvé.', 'No model found.'))); return; }
        const cards = models.map((model) => {
            const [owner, ...rest] = model.id.split('/');
            const repo = rest.join('/') || model.id;
            const stem = repo.replace(/-(i1-)?gguf$/i, '');
            return card({
                target, repo: model.id, name: `hf.co/${model.id}`, stem, title: repo, size: '',
                chips: (model.tags || []).slice(0, 4).map((tag) => [tag, '']),
                desc: `${model.pipeline ? `${model.pipeline} · ` : ''}${T('par', 'by')} ${owner}`,
                meta: `⬇ ${compact(model.downloads)} · ♥ ${compact(model.likes)}`,
            });
        });
        grid.replaceChildren(...cards);
        cards.forEach((node) => loadSize(node.spec.repo, node.querySelector('.cat-size')));
    }

    let hfRequest = 0;
    async function renderHf() {
        const q = query();
        const request = ++hfRequest;
        const defaults = $('#hf-default');
        const grid = $('#hf-grid');
        defaults.classList.toggle('hidden', Boolean(q));
        grid.classList.toggle('hidden', !q);
        const boxes = q ? [grid] : [$('#hf-popular'), $('#hf-downloads')];
        boxes.forEach((box) => { if (!box.querySelector('.cat-card')) box.replaceChildren(el('div', 'catalog-empty', q ? T('Recherche…', 'Searching…') : T('Chargement…', 'Loading…'))); });
        try {
            const results = q ? [await fetchHf(q, 'downloads', 30)]
                : await Promise.all([fetchHf('', 'trendingScore', 12), fetchHf('', 'downloads', 12)]);
            if (request !== hfRequest) return;
            boxes.forEach((box, index) => renderHfCards(box, results[index]));
        } catch (error) {
            if (request !== hfRequest) return;
            boxes.forEach((box) => box.replaceChildren(el('div', 'catalog-empty', `${T('Erreur', 'Error')} : ${error.message}`)));
        }
    }

    // ---------- window ----------
    function render() {
        if (!modal.classList.contains('active')) return;
        renderStatus();
        if (tab === 'installed') renderInstalled();
        else if (tab === 'curated') renderCurated();
        else modal.querySelectorAll('#catalog-pane-hf .cat-card').forEach(paintCard);
    }
    function applySearch() {
        if (tab === 'hf') { renderStatus(); renderHf(); }
        else render();
    }
    function showTab(name) {
        tab = name;
        $$('.catalog-tab').forEach((t) => t.classList.toggle('active', t.dataset.cat === name));
        $('#catalog-pane-curated').classList.toggle('hidden', name !== 'curated');
        $('#catalog-pane-hf').classList.toggle('hidden', name !== 'hf');
        $('#catalog-pane-installed').classList.toggle('hidden', name !== 'installed');
        applySearch();
    }
    function updateChrome() {
        const title = $('#catalog-title');
        if (title) {
            title.textContent = target === 'gguf'
                ? T('Modèles GGUF locaux à installer', 'Local GGUF models to install')
                : T('Modèles Ollama à installer', 'Ollama models to install');
        }
        $$('.catalog-target').forEach((node) => node.classList.toggle('active', node.dataset.target === target));
    }

    let ticks = 0;
    setInterval(async () => {
        const open = modal.classList.contains('active');
        const active = [...downloads.values()].some((d) => d.target === 'gguf' && d.state === 'active');
        if (open || active) await pollPulls();
        // Models added or removed outside this window show up by themselves.
        if (open && ++ticks % 4 === 0 && !document.hidden && await refreshInstalledLists()) render();
    }, 1000);

    async function open() {
        modal.classList.add('active');
        target = state.config.catalogTarget || 'gguf';
        updateChrome();
        render();
        const loading = loadLive(target);
        await refreshInstalledLists();
        render();
        paintDownloads();
        await loading;
        if (tab === 'hf') renderHf();
    }

    $('#catalog-btn')?.addEventListener('click', open);
    $('#close-catalog')?.addEventListener('click', () => modal.classList.remove('active'));
    modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('active'); });
    $('#close-quant')?.addEventListener('click', () => quantModal.classList.remove('active'));
    quantModal?.addEventListener('click', (e) => { if (e.target === quantModal) quantModal.classList.remove('active'); });
    $$('.catalog-target').forEach((node) => node.addEventListener('click', async () => {
        target = node.dataset.target || 'gguf';
        state.config.catalogTarget = target;
        saveState();
        updateChrome();
        showTab('curated');
        const loading = loadLive(target);
        await refreshInstalledLists();
        render();
        await loading;
    }));
    $$('.catalog-tab').forEach((node) => node.addEventListener('click', () => showTab(node.dataset.cat)));

    const search = $('#catalog-search-input');
    let searchTimer = null;
    search?.addEventListener('input', () => {
        clearTimeout(searchTimer);
        if (search.value.trim().length === 1) return;
        searchTimer = setTimeout(applySearch, 250);
    });
    search?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); clearTimeout(searchTimer); applySearch(); }
    });

    // Used by main.js (language change, deletion from the settings).
    window.updateCatalogChrome = () => { updateChrome(); render(); paintDownloads(); };
    window.renderInstalledCatalog = () => { refreshInstalledLists().then(render); };

    pollPulls(); // a download started before a page reload reappears
})();
