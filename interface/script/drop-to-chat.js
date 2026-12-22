// Drag a document anywhere in the IDE and it lands in the chat: files and whole
// folders from Windows, or entries of the project explorer. Any format.
(() => {
    const TREE = 'application/x-zaalis-path';
    const SKIPPED = /(^|\/)(node_modules|\.git|__pycache__|dist|build|target|\.DS_Store|Thumbs\.db)(\/|$)/;
    const IMAGE = /^image\/(png|jpeg|gif|webp)$/;
    const IMAGE_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
    const MAX_FILES = 200, PER_FILE = 40000, FOLDER_TEXT = 200000, MAX_BYTES = 20 * 1024 * 1024;
    const en = () => state.language === 'en';
    const types = (e) => [...(e.dataTransfer?.types || [])];
    const carries = (e) => types(e).includes('Files') || types(e).includes(TREE);

    const veil = document.createElement('div');
    veil.id = 'drop-to-chat';
    veil.hidden = true;
    veil.innerHTML = '<div><strong></strong><small></small></div>';
    const style = document.createElement('style');
    style.textContent = '#drop-to-chat{position:fixed;z-index:99999;display:grid;place-items:center;padding:12px;box-sizing:border-box;pointer-events:none;border-radius:16px;background:rgba(10,10,14,.6);backdrop-filter:blur(4px)}'
        + '#drop-to-chat[hidden]{display:none}#drop-to-chat>div{padding:22px 26px;border:2px dashed var(--accent,#7c7ff0);border-radius:18px;text-align:center;color:#fff}'
        + '#drop-to-chat strong{display:block;font-size:16px}#drop-to-chat small{opacity:.75}';
    document.head.append(style);
    document.body.append(veil);

    function showVeil() {
        const rect = document.getElementById('ai-panel')?.getBoundingClientRect();
        const box = rect && rect.width > 80 ? rect : { left: 0, top: 0, width: innerWidth, height: innerHeight };
        Object.assign(veil.style, { left: box.left + 'px', top: box.top + 'px', width: box.width + 'px', height: box.height + 'px' });
        veil.querySelector('strong').textContent = en() ? 'Drop into the chat' : 'Dépose dans le chat';
        veil.querySelector('small').textContent = en() ? 'Photos, files or folders' : 'Photos, fichiers ou dossiers';
        veil.hidden = false;
    }
    let hideTimer = 0;
    const hideVeil = () => { clearTimeout(hideTimer); veil.hidden = true; };

    addEventListener('dragover', (e) => {
        if (!carries(e)) return;
        // Explorer entries dragged back over the explorer are not a drop.
        if (types(e).includes(TREE) && e.target.closest?.('#file-tree')) return hideVeil();
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        showVeil();
        // dragover repeats while the pointer is over the window.
        clearTimeout(hideTimer);
        hideTimer = setTimeout(hideVeil, 250);
    }, true);
    addEventListener('dragend', hideVeil, true);
    addEventListener('drop', async (e) => {
        if (!carries(e)) return;
        hideVeil();
        const tree = e.dataTransfer.getData(TREE);
        if (tree && e.target.closest?.('#file-tree')) return;
        e.preventDefault();
        e.stopPropagation();
        // Entries must be read before the first await: the list empties afterwards.
        const entries = tree ? [] : [...e.dataTransfer.items].map(i => i.webkitGetAsEntry?.()).filter(Boolean);
        const loose = tree || entries.length ? [] : [...e.dataTransfer.files];
        if (!document.querySelector('#view-chat.active, #view-agents.active')) switchToChatView();
        try {
            if (tree) await fromProject(JSON.parse(tree));
            for (const file of loose) addAttachment(file);
            for (const entry of entries) {
                if (entry.isFile) addAttachment(await new Promise((ok, ko) => entry.file(ok, ko)));
                else await fromFolder(entry);
            }
        } catch (error) {
            console.warn('[drop] lecture impossible', error);
        }
        const active = document.querySelector('.ai-view.active textarea');
        active?.focus();
    }, true);

    function addFolder(name, files, skipped) {
        let budget = FOLDER_TEXT, body = `Arborescence (${files.length} fichiers) :\n${files.map(f => f.path).join('\n')}\n`;
        for (const file of files) {
            if (budget <= 0 || file.text == null) continue;
            const slice = file.text.slice(0, Math.min(PER_FILE, budget));
            budget -= slice.length;
            body += `\n--- ${file.path}${slice.length < file.text.length ? ' (début)' : ''} ---\n${slice}\n`;
        }
        if (skipped) body += '\n(Dossier trop grand : liste tronquée.)';
        state.attachments.push({ name: name + '/', ext: 'DIR', isImage: false, content: body });
        renderAttachments();
    }

    async function fromFolder(root) {
        const files = [];
        let skipped = false, read = 0;
        async function walk(entry, prefix) {
            const path = prefix + entry.name;
            if (SKIPPED.test(path)) return;
            if (files.length >= MAX_FILES) { skipped = true; return; }
            if (entry.isFile) {
                const file = await new Promise((ok, ko) => entry.file(ok, ko)).catch(() => null);
                if (!file) return;
                const text = read < FOLDER_TEXT ? await zaalisFileText(file) : null;
                read += Math.min(PER_FILE, text?.length || 0);
                files.push({ path, text });
                return;
            }
            const reader = entry.createReader();
            for (;;) {
                const batch = await new Promise(ok => reader.readEntries(ok, () => ok([])));
                if (!batch.length) break;
                for (const child of batch) await walk(child, path + '/');
            }
        }
        await walk(root, '');
        addFolder(root.name, files, skipped);
    }

    const query = (path) => `root=${encodeURIComponent(state.projectRoot || '')}&path=${encodeURIComponent(path)}`;
    async function projectFile(path, name) {
        const res = await fetch(`/api/file/raw?${query(path)}`);
        if (!res.ok) return null;
        const blob = await res.blob();
        const ext = (name.split('.').pop() || '').toLowerCase();
        return new File([blob], name, { type: IMAGE_EXT[ext] || '' });
    }

    async function fromProject({ path, name, isDirectory }) {
        if (!isDirectory) {
            const file = await projectFile(path, name);
            // The path travels with the name, so the AI can act on the real file.
            if (file) addAttachment(file, path);
            else state.attachments.push({ name: path, ext: fileExtLabel(name), isImage: false, content: `[Fichier du projet : ${path} — non joint (illisible ou trop volumineux), lis-le depuis le disque.]` });
            renderAttachments();
            return;
        }
        const files = [];
        let skipped = false, read = 0;
        async function walk(folder) {
            const res = await fetch(`/api/files?${query(folder)}`);
            const list = res.ok ? await res.json() : [];
            for (const item of Array.isArray(list) ? list : []) {
                if (SKIPPED.test(item.path.replace(/\\/g, '/'))) continue;
                if (files.length >= MAX_FILES) { skipped = true; return; }
                if (item.isDirectory) { await walk(item.path); continue; }
                let text = null;
                if (read < FOLDER_TEXT && !IMAGE.test(IMAGE_EXT[(item.name.split('.').pop() || '').toLowerCase()] || '')) {
                    const file = await projectFile(item.path, item.name);
                    if (file && file.size <= MAX_BYTES) text = await zaalisFileText(file);
                    read += Math.min(PER_FILE, text?.length || 0);
                }
                files.push({ path: item.path, text });
            }
        }
        await walk(path);
        addFolder(path, files, skipped);
    }
})();
