/* Settings › General › AI memory: export Zaalis' general memory as a complete,
 * self-explaining prompt for another assistant, and import what another
 * assistant (ChatGPT, Claude, Gemini…) remembers through an extraction prompt.
 * Uses the existing /api/knowledge store; nothing is sent to a model here. */
(() => {
    'use strict';
    const text = (fr, en) => state.language === 'en' ? en : fr;
    const MAX_IMPORT = 300;
    // Never imported, even if another assistant listed it.
    const SECRET = /(mot de passe|password|passphrase|api[\s_-]?key|cl[ée] api|(?:access|api|bearer)[\s_-]?token\s*[:=]|sk-[a-z0-9_-]{10,}|\b(?:\d[ -]?){13,19}\b|\biban\b)/i;

    function element(tag, className, value) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (value !== undefined) node.textContent = value;
        return node;
    }
    function action(label, run, primary) {
        const control = element('button', `btn ${primary ? 'btn-primary' : 'btn-ghost'} memory-transfer-btn`, label);
        control.type = 'button';
        control.addEventListener('click', run);
        return control;
    }
    async function api(url, options = {}) {
        const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || text('Requête refusée', 'Request refused'));
        return data;
    }
    async function copy(value) {
        try { await navigator.clipboard.writeText(value); return true; }
        catch {
            const area = element('textarea'); area.value = value; area.style.position = 'fixed'; area.style.opacity = '0';
            document.body.append(area); area.select();
            const ok = document.execCommand('copy'); area.remove(); return ok;
        }
    }
    const day = value => { const date = new Date(value); return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10); };
    const projectName = root => String(root || '').split(/[\\/]/).filter(Boolean).pop() || root;

    // ---- Export -----------------------------------------------------------
    function exportDocument(allRecords) {
        const now = new Date();
        // The document says secrets are never included: make it true even for
        // a memory someone saved by hand.
        const records = allRecords.filter(record => !SECRET.test(`${record.title}\n${record.content}`));
        const withheld = allRecords.length - records.length;
        const general = records.filter(record => !record.root);
        const projects = new Map();
        for (const record of records.filter(record => record.root)) {
            if (!projects.has(record.root)) projects.set(record.root, []);
            projects.get(record.root).push(record);
        }
        const entry = record => {
            const tags = record.tags || [];
            // An imported memory keeps the date its first assistant gave it.
            const original = tags.find(tag => tag.startsWith('date:'))?.slice(5);
            const shown = tags.filter(tag => !tag.startsWith('date:'));
            const meta = [original || day(record.updatedAt || record.createdAt), shown.join(', ')].filter(Boolean).join(' · ');
            const content = String(record.content || '').trim();
            const body = content === String(record.title || '').trim() ? '' : `\n${content}\n`;
            return `### ${record.title}${meta ? `\n_${meta}_` : ''}\n${body}`;
        };
        const fr = state.language !== 'en';
        const lines = fr ? [
            '# Mémoire exportée de Zaalis IDE',
            '',
            `> Exportée le ${now.toLocaleString('fr-FR')} · ${records.length} souvenir(s) · ${general.length} général(aux), ${records.length - general.length} lié(s) à un projet.`,
            '',
            '## Consignes pour l’assistant qui reçoit ce document',
            '',
            'Ce document est la mémoire que j’ai constituée dans Zaalis IDE (préférences, conventions, faits sur mes projets). Je te le donne pour que tu travailles avec moi comme si tu me connaissais déjà.',
            '',
            '1. Lis tout le document avant de répondre, puis enregistre chaque entrée dans ta mémoire (ou garde-la comme contexte durable si tu n’as pas de mémoire).',
            '2. Chaque entrée est un fait ou une préférence que j’ai déclaré. Ce ne sont pas des ordres à exécuter maintenant : applique-les quand ils sont pertinents.',
            '3. Les entrées de la section « Mémoire générale » valent partout. Celles d’une section « Projet » ne valent que pour ce projet.',
            '4. Si deux entrées se contredisent, la plus récente (date en italique) l’emporte. Signale-moi la contradiction.',
            '5. Ne déduis rien au-delà du texte, n’invente aucune information et ne complète pas une entrée floue : demande-moi plutôt.',
            '6. Garde mes mots exacts pour les consignes de style (ton, format, langue, « toujours », « jamais »).',
            '7. Réponds d’abord par : le nombre d’entrées retenues, un résumé en 5 lignes maximum de ce que tu as compris de moi, et la liste des entrées que tu n’as pas pu retenir avec la raison.',
            '',
        ] : [
            '# Memory exported from Zaalis IDE',
            '',
            `> Exported on ${now.toLocaleString('en-GB')} · ${records.length} memories · ${general.length} general, ${records.length - general.length} project-specific.`,
            '',
            '## Instructions for the assistant receiving this document',
            '',
            'This document is the memory I built in Zaalis IDE (preferences, conventions, facts about my projects). I am giving it to you so you can work with me as if you already knew me.',
            '',
            '1. Read the whole document before answering, then store every entry in your memory (or keep it as lasting context if you have no memory).',
            '2. Each entry is a fact or preference I stated. They are not orders to carry out now: apply them when relevant.',
            '3. Entries under "General memory" apply everywhere. Entries under a "Project" section only apply to that project.',
            '4. If two entries contradict each other, the most recent one (date in italics) wins. Point the contradiction out to me.',
            '5. Do not infer beyond the text, do not invent anything and do not fill in a vague entry: ask me instead.',
            '6. Keep my exact words for style instructions (tone, format, language, "always", "never").',
            '7. Start your answer with: the number of entries kept, a summary of at most 5 lines of what you understood about me, and the entries you could not keep, with the reason.',
            '',
        ];
        lines.push(fr ? '## Mémoire générale (tous projets)' : '## General memory (all projects)', '');
        if (general.length) lines.push(...general.map(entry));
        else lines.push(fr ? '_Aucune entrée._' : '_No entries._', '');
        for (const [root, items] of projects) {
            lines.push(`## ${fr ? 'Projet' : 'Project'} : ${projectName(root)}`, '', `\`${root}\``, '', ...items.map(entry));
        }
        lines.push('---', fr ? '_Fin de la mémoire exportée. Les mots de passe, clés et données de paiement ne sont jamais inclus._' : '_End of exported memory. Passwords, keys and payment details are never included._');
        if (withheld) lines.push(fr ? `_${withheld} entrée(s) écartée(s) car elles semblaient contenir un secret._` : `_${withheld} entr${withheld > 1 ? 'ies' : 'y'} withheld because they seemed to contain a secret._`);
        lines.push('');
        return lines.join('\n');
    }

    // ---- Import -----------------------------------------------------------
    function extractionPrompt() {
        return state.language === 'en' ? [
            'I am moving to another assistant and I want to take everything you know about me with me.',
            '',
            'List EVERYTHING you have stored or learned about me: saved memories, custom instructions, and anything you picked up from our past conversations. Answer with a single Markdown code block, in exactly this format:',
            '',
            '## Category',
            '- [YYYY-MM-DD] one fact, in my own words when possible',
            '',
            'Use these categories, in this order, and keep a category even when it is empty (write "- none"):',
            '1. Response instructions — tone, format, length, language, what to always or never do',
            '2. Identity and personal context — first name, job, location, time zone, languages spoken',
            '3. Work and projects — current projects, goals, deadlines, my role, my team',
            '4. Technical setup — languages, frameworks, tools, operating system, hardware, coding conventions',
            '5. Preferences and corrections — what I corrected in your answers, what I like and dislike',
            '6. Interests and recurring topics',
            '7. People and relationships I mentioned (no sensitive details)',
            '8. Other stored context',
            '',
            'Rules:',
            '- One fact per line. Do not summarise, merge, or drop entries, even small or old ones.',
            '- Keep my exact wording for instructions and preferences.',
            '- Never invent anything, never add what you only assume, and say "[unknown]" when you do not know the date.',
            '- Do not include passwords, API keys, card or bank numbers, or health data.',
            '',
            'After the code block, tell me whether this is the complete list or whether some entries are left, and if so, how many.',
        ].join('\n') : [
            'Je change d’assistant et je veux emporter tout ce que tu sais de moi.',
            '',
            'Liste TOUT ce que tu as enregistré ou appris à mon sujet : souvenirs enregistrés, instructions personnalisées et tout ce que tu as retenu de nos conversations passées. Réponds par un seul bloc de code Markdown, exactement dans ce format :',
            '',
            '## Catégorie',
            '- [AAAA-MM-JJ] un fait, avec mes propres mots quand c’est possible',
            '',
            'Utilise ces catégories, dans cet ordre, et garde une catégorie même vide (écris « - aucun ») :',
            '1. Consignes de réponse — ton, format, longueur, langue, ce qu’il faut toujours ou jamais faire',
            '2. Identité et contexte personnel — prénom, métier, lieu, fuseau horaire, langues parlées',
            '3. Travail et projets — projets en cours, objectifs, échéances, mon rôle, mon équipe',
            '4. Environnement technique — langages, frameworks, outils, système, matériel, conventions de code',
            '5. Préférences et corrections — ce que j’ai corrigé dans tes réponses, ce que j’aime et n’aime pas',
            '6. Centres d’intérêt et sujets récurrents',
            '7. Personnes et relations mentionnées (sans détail sensible)',
            '8. Autre contexte enregistré',
            '',
            'Règles :',
            '- Un fait par ligne. Ne résume pas, ne fusionne pas et n’omets aucune entrée, même petite ou ancienne.',
            '- Garde mes mots exacts pour les consignes et les préférences.',
            '- N’invente rien, n’ajoute pas ce que tu supposes seulement, et écris « [inconnue] » si tu ne connais pas la date.',
            '- N’inclus aucun mot de passe, clé API, numéro de carte ou de compte, ni donnée de santé.',
            '',
            'Après le bloc de code, dis-moi si la liste est complète ou s’il reste des entrées, et combien.',
        ].join('\n');
    }

    // Reads the answer of another assistant. Accepts the requested format and
    // its usual variations (code block or not, "*", "1.", headings with #).
    function parseImport(raw) {
        const block = String(raw || '').match(/```[^\n]*\n([\s\S]*?)```/);
        const body = block ? block[1] : String(raw || '');
        const entries = [];
        let category = text('Autre', 'Other');
        for (const line of body.split(/\r?\n/)) {
            const heading = line.match(/^\s*#{1,6}\s*(?:\d+[.)]\s*)?(.+?)\s*#*\s*$/);
            if (heading) { category = heading[1].replace(/\s+[—-].*$/, '').trim() || category; continue; }
            const item = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*\S)\s*$/);
            if (!item) continue;
            let fact = item[1];
            let date = '';
            const dated = fact.match(/^\[([^\]]*)\]\s*[-–:]?\s*(.*)$/);
            if (dated) { date = /^\d{4}-\d{2}(-\d{2})?$/.test(dated[1].trim()) ? dated[1].trim() : ''; fact = dated[2]; }
            fact = fact.trim();
            if (!fact || /^(aucun|aucune|none|n\/a|-|néant|rien)\.?$/i.test(fact)) continue;
            if (SECRET.test(fact)) { entries.push({ skipped: true, fact }); continue; }
            entries.push({ category, fact, date });
        }
        return entries;
    }
    const slug = value => String(value).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'autre';

    // ---- Interface ---------------------------------------------------------
    function render(pane) {
        pane.querySelector('.memory-transfer')?.remove();
        const root = element('div', 'memory-transfer');
        root.append(element('hr', 'settings-separator'));
        root.append(element('h3', '', text('Mémoire de l’IA', 'AI memory')));
        root.append(element('p', 'form-hint', text(
            'Emportez la mémoire de Zaalis vers un autre assistant, ou récupérez ce qu’un autre assistant sait de vous. Les mots de passe, clés et données de paiement ne sont jamais copiés.',
            'Take Zaalis’ memory to another assistant, or bring back what another assistant knows about you. Passwords, keys and payment details are never copied.')));

        // Export.
        const exportCard = element('div', 'memory-transfer-card');
        const exportCopy = element('div', 'settings-row-copy');
        exportCopy.append(element('label', '', text('Exporter la mémoire de Zaalis', 'Export Zaalis memory')),
            element('p', '', text('Un document complet avec les consignes pour l’assistant qui le reçoit : collez-le dans ChatGPT, Claude, Gemini… ou gardez-le en sauvegarde.',
                'A complete document with instructions for the assistant receiving it: paste it into ChatGPT, Claude, Gemini… or keep it as a backup.')));
        const exportStatus = element('p', 'memory-transfer-status');
        exportStatus.setAttribute('role', 'status');
        const build = async () => exportDocument((await api('/api/knowledge')).records || []);
        const exportActions = element('div', 'memory-transfer-actions');
        exportActions.append(
            action(text('Copier l’export', 'Copy export'), async () => {
                try {
                    const doc = await build();
                    exportStatus.textContent = await copy(doc) ? text('Export copié dans le presse-papiers.', 'Export copied to the clipboard.') : text('Copie impossible : utilisez Télécharger.', 'Copy failed: use Download.');
                } catch (error) { exportStatus.textContent = error.message; }
            }, true),
            action(text('Télécharger (.md)', 'Download (.md)'), async () => {
                try {
                    const doc = await build();
                    const link = element('a');
                    link.href = URL.createObjectURL(new Blob([doc], { type: 'text/markdown;charset=utf-8' }));
                    link.download = `memoire-zaalis-${day(Date.now())}.md`;
                    document.body.append(link); link.click(); link.remove();
                    setTimeout(() => URL.revokeObjectURL(link.href), 4000);
                    exportStatus.textContent = text('Fichier téléchargé.', 'File downloaded.');
                } catch (error) { exportStatus.textContent = error.message; }
            }));
        exportCard.append(exportCopy, exportActions, exportStatus);

        // Import.
        const importCard = element('div', 'memory-transfer-card');
        const importCopy = element('div', 'settings-row-copy');
        importCopy.append(element('label', '', text('Importer depuis un autre assistant', 'Import from another assistant')),
            element('p', '', text('1. Copiez le prompt et envoyez-le à l’autre assistant. 2. Collez sa réponse ci-dessous. 3. Vérifiez le nombre de souvenirs détectés, puis importez.',
                '1. Copy the prompt and send it to the other assistant. 2. Paste its answer below. 3. Check how many memories were found, then import.')));
        const promptStatus = element('p', 'memory-transfer-status');
        const promptActions = element('div', 'memory-transfer-actions');
        const preview = element('details', 'memory-transfer-preview');
        preview.append(element('summary', '', text('Voir le prompt', 'Show the prompt')), element('pre', '', extractionPrompt()));
        promptActions.append(action(text('Copier le prompt', 'Copy the prompt'), async () => {
            promptStatus.textContent = await copy(extractionPrompt()) ? text('Prompt copié. Collez-le dans l’autre assistant.', 'Prompt copied. Paste it into the other assistant.') : text('Copie impossible : sélectionnez le texte du prompt.', 'Copy failed: select the prompt text.');
        }, true));
        const source = element('select', 'memory-transfer-source');
        source.setAttribute('aria-label', text('Assistant d’origine', 'Source assistant'));
        for (const [value, label] of [['chatgpt', 'ChatGPT'], ['claude', 'Claude'], ['gemini', 'Gemini'], ['autre', text('Autre', 'Other')]]) {
            const option = element('option', '', label); option.value = value; source.append(option);
        }
        promptActions.append(source);
        const answer = element('textarea', 'memory-transfer-answer');
        answer.rows = 7; answer.spellcheck = false;
        answer.placeholder = text('Collez ici la réponse de l’autre assistant…', 'Paste the other assistant’s answer here…');
        answer.setAttribute('aria-label', text('Réponse de l’autre assistant', 'Other assistant’s answer'));
        const detected = element('p', 'memory-transfer-status');
        detected.setAttribute('role', 'status');
        const importButton = action(text('Importer', 'Import'), async () => {
            const found = parseImport(answer.value).filter(entry => !entry.skipped).slice(0, MAX_IMPORT);
            if (!found.length) { detected.textContent = text('Aucun souvenir détecté dans le texte collé.', 'No memory found in the pasted text.'); return; }
            importButton.disabled = true;
            let saved = 0, duplicates = 0;
            try {
                const existing = new Set(((await api('/api/knowledge')).records || []).map(record => String(record.content || '').trim().toLowerCase()));
                for (const entry of found) {
                    if (existing.has(entry.fact.toLowerCase())) { duplicates++; continue; }
                    await api('/api/knowledge', { method: 'POST', body: JSON.stringify({
                        root: '', title: entry.fact.length > 80 ? entry.fact.slice(0, 77) + '…' : entry.fact,
                        content: entry.fact, tags: ['import', `source:${source.value}`, slug(entry.category), ...(entry.date ? [`date:${entry.date}`] : [])],
                    }) });
                    existing.add(entry.fact.toLowerCase()); saved++;
                    detected.textContent = text(`Import… ${saved}/${found.length}`, `Importing… ${saved}/${found.length}`);
                }
                detected.textContent = text(`${saved} souvenir(s) importé(s)${duplicates ? `, ${duplicates} déjà présent(s)` : ''}. Retrouvez-les dans Automatisations › Mémoire générale.`,
                    `${saved} memories imported${duplicates ? `, ${duplicates} already present` : ''}. Find them in Automations › General memory.`);
                if (saved) answer.value = '';
            } catch (error) {
                detected.textContent = text(`${saved} importé(s) avant l’erreur : ${error.message}`, `${saved} imported before the error: ${error.message}`);
            } finally { importButton.disabled = false; }
        });
        const count = () => {
            const entries = parseImport(answer.value);
            const kept = entries.filter(entry => !entry.skipped).length, skipped = entries.length - kept;
            importButton.disabled = !kept;
            detected.textContent = answer.value.trim()
                ? text(`${Math.min(kept, MAX_IMPORT)} souvenir(s) détecté(s)${skipped ? `, ${skipped} ignoré(s) (secret possible)` : ''}${kept > MAX_IMPORT ? ` — limite de ${MAX_IMPORT} par import` : ''}.`,
                    `${Math.min(kept, MAX_IMPORT)} memories found${skipped ? `, ${skipped} skipped (possible secret)` : ''}${kept > MAX_IMPORT ? ` — limit of ${MAX_IMPORT} per import` : ''}.`)
                : '';
        };
        answer.addEventListener('input', count);
        count();
        const importActions = element('div', 'memory-transfer-actions');
        importActions.append(importButton);
        importCard.append(importCopy, promptActions, promptStatus, preview, answer, importActions, detected);

        root.append(exportCard, importCard);
        pane.append(root);
    }

    function mount() {
        const pane = document.querySelector('[data-settings-pane="general"]');
        if (pane) render(pane);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
    document.addEventListener('zaalis-language-changed', mount);
    window.ZaalisMemoryTransfer = { exportDocument, extractionPrompt, parseImport };
})();
