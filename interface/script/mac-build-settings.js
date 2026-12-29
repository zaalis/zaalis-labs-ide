/* Settings › « Mac de compilation »: the associated Macs, when to build, and
 * the association itself. The assistant page is filled by mac-build-assistant
 * when the server offers it. */
(() => {
    'use strict';
    const { node, button, text } = window.ZaalisUI;
    const { api, refresh, view, say, attempt, explain, own, onChange, way, size, svg } = window.ZaalisMacBuild;
    const pane = document.querySelector('[data-settings-pane="mac"]'); if (!pane) return;
    const hero = node('section', 'mac-hero'), paths = node('section', 'mac-paths'), list = node('div', 'mac-list'), rules = node('div', 'mac-rules');
    const add = button('', () => open(), 'ui-button mac-add');
    pane.append(node('h3', '', text('Mac de compilation', 'Build Mac')),
        node('p', 'form-hint', text('Zaalis envoie le projet ouvert sur votre Mac, le compile là-bas et rapporte les fichiers sur ce PC. Aucun compte Apple n’est nécessaire.', 'Zaalis sends the open project to your Mac, builds it there and brings the files back to this PC. No Apple account is needed.')),
        hero, paths, list, add, rules);

    const ICONS = {
        cable: '<path d="M9 7V3m6 4V3M7 7h10v4a5 5 0 0 1-10 0zm5 9v5"/>',
        ethernet: '<rect x="4" y="5" width="16" height="12" rx="2"/><path d="M8 17v3h8v-3M8 9v3m4-3v3m4-3v3"/>',
        wifi: '<path d="M2 9a15 15 0 0 1 20 0M5 13a10 10 0 0 1 14 0M8.5 16.5a5 5 0 0 1 7 0"/><path d="M12 20h.01"/>',
        none: '<circle cx="12" cy="12" r="9"/><path d="m8 8 8 8"/>'
    };
    const WAYS = [
        ['cable', 'Câble USB-C / Thunderbolt', 'USB-C / Thunderbolt cable', 'Le plus rapide. Il faut un câble et deux ports USB4 ou Thunderbolt.', 'Fastest. Needs a cable and two USB4 or Thunderbolt ports.'],
        ['ethernet', 'Câble Ethernet', 'Ethernet cable', 'Sur la même box, ou directement entre les deux.', 'Through the same router, or straight between the two.'],
        ['wifi', 'Wi-Fi', 'Wi-Fi', 'Le Mac et ce PC sur le même réseau.', 'The Mac and this PC on the same network.']
    ];
    // Macs seen on the network while none is associated yet.
    let seen = [], scanning = false;

    function drawHero(data) {
        const mac = data.macs.find(item => item.selected);
        let state = 'none', icon = 'none', title, detail;
        if (!mac) {
            const found = seen[0];
            if (found) {
                state = 'found'; icon = found.link || 'wifi';
                title = text(`${found.name} détecté`, `${found.name} detected`);
                detail = `${way(found.link, found.speed) || text('Sur le réseau', 'On the network')} · ${text('il reste à l’associer (une seule fois)', 'it only has to be added, once')}`;
            } else {
                title = text('Aucun Mac associé', 'No Mac yet');
                detail = text('Branchez le câble et activez « Session à distance » sur le Mac : il apparaîtra ici tout seul.', 'Plug the cable in and turn on “Remote Login” on the Mac: it shows up here by itself.');
            }
        } else if (mac.presence.status === 'ready') {
            state = 'ready'; icon = mac.via || 'ethernet';
            title = text(`${mac.name} est connecté`, `${mac.name} is connected`);
            detail = [way(mac.via, mac.speed), mac.chip, mac.macos && `macOS ${mac.macos}`].filter(Boolean).join(' · ');
        } else {
            state = mac.presence.status === 'blocked' ? 'blocked' : 'away';
            title = `${mac.name} : ${say(mac.presence.status).toLowerCase()}`;
            detail = [mac.presence.message, mac.presence.fix].filter(Boolean).join(' ') || text('Recherche du Mac…', 'Looking for the Mac…');
        }
        const badge = node('span', 'mac-hero-icon'), words = node('div', 'mac-hero-words'), actions = node('div', 'mac-note-actions');
        badge.innerHTML = svg(ICONS[icon] || ICONS.none, 24); words.append(node('strong', '', title), node('p', '', detail));
        if (mac) actions.append(button(text('Vérifier maintenant', 'Check now'), event => attempt(async () => { event.target.disabled = true; try { await api(`/macs/${mac.id}/check`, 'POST'); } finally { await refresh(); } })));
        else if (seen[0]) actions.append(button(text('Associer ce Mac', 'Add this Mac'), () => open(), 'ui-button mac-primary'));
        if (actions.childElementCount) words.append(actions);
        hero.dataset.state = state; hero.replaceChildren(badge, words);
    }

    // The order Zaalis tries the links in, and what each is doing right now.
    function drawPaths(data) {
        const mac = data.macs.find(item => item.selected), rows = node('ol', 'mac-ways');
        const used = mac?.presence.status === 'ready' ? mac.via : '';
        for (const [kind, fr, en, hintFr, hintEn] of WAYS) {
            const link = data.links.find(item => item.kind === kind), row = node('li'), mark = node('span', 'mac-way-icon'), words = node('div');
            const found = seen.some(item => item.link === kind);
            const [state, label] = used === kind ? ['used', text('Utilisé', 'In use')]
                : !link ? ['off', text('Non branché', 'Not plugged in')]
                    : found ? ['ready', text('Mac détecté', 'Mac detected')]
                        : ['ready', text('Branché', 'Plugged in')];
            mark.innerHTML = svg(ICONS[kind], 16);
            words.append(node('strong', '', text(fr, en)), node('small', '', link && kind === 'cable' ? text(`Câble reconnu · ${String(link.speed).replace('bps', 'bit/s')}`, `Cable recognised · ${String(link.speed).replace('bps', 'bit/s')}`) : text(hintFr, hintEn)));
            row.dataset.state = state; row.append(mark, words, node('span', 'mac-badge', label)); rows.append(row);
        }
        paths.replaceChildren(node('h4', '', text('Comment ce PC rejoint le Mac', 'How this PC reaches the Mac')),
            node('p', 'form-hint', text('Zaalis choisit tout seul, dans cet ordre, et change dès que vous branchez ou débranchez.', 'Zaalis chooses by itself, in this order, and switches as soon as you plug or unplug.')), rows);
    }

    // What this Mac can build: each tool present or not, and how to get it.
    function card(mac) {
        const box = node('article', 'mac-card'), head = node('header');
        box.dataset.state = mac.presence.status;
        head.append(node('strong', '', [mac.name, mac.chip].filter(Boolean).join(' · ')), node('span', 'mac-clock', [mac.macos && `macOS ${mac.macos}`, mac.freeBytes && `${size(mac.freeBytes)} ${text('libres', 'free')}`].filter(Boolean).join(' · ')));
        const tools = node('ul', 'mac-tools');
        for (const [name, value] of [['Xcode', mac.xcode], ['Node.js', mac.node], ['Rust', mac.rust]]) {
            const item = node('li', '', value ? `${name} ${value.replace(/^cargo\s+/, '').split(' ')[0]}` : `${name} ${text('absent', 'missing')}`);
            item.dataset.state = value ? 'ok' : 'off'; tools.append(item);
        }
        box.append(head, tools);
        if (mac.rosetta) box.append(node('p', 'form-hint', text('Le terminal de ce Mac passe par Rosetta : Zaalis compile quand même pour Apple Silicon.', 'This Mac’s terminal runs under Rosetta: Zaalis still builds for Apple Silicon.')));
        if (mac.missing.length) {
            const more = node('details'), items = node('ul'); more.append(node('summary', '', text(`Comment ajouter les outils manquants (${mac.missing.length})`, `How to add the missing tools (${mac.missing.length})`)), items);
            for (const item of mac.missing) items.append(node('li', '', `${item.message} ${item.fix}`));
            more.append(node('p', 'form-hint', text('Installez seulement ceux dont vos projets ont besoin.', 'Install only those your projects need.')));
            box.append(more);
        }
        const line = node('div', 'mac-note-actions');
        if (!mac.selected) line.append(button(text('Utiliser ce Mac', 'Use this Mac'), () => attempt(async () => { await api(`/macs/${mac.id}/select`, 'POST'); await refresh(); })));
        line.append(button(text('Dissocier ce Mac', 'Remove this Mac'), () => remove(mac)));
        box.append(line); return box;
    }
    async function remove(mac) {
        const sure = await confirm_(text(`Dissocier ${mac.name} ?`, `Remove ${mac.name}?`), text('La clé est effacée sur ce PC et sur le Mac. Les dossiers ZaalisBuilds du Mac restent en place.', 'The key is erased on this PC and on the Mac. The ZaalisBuilds folders on the Mac stay.'), text('Dissocier', 'Remove'));
        if (!sure) return;
        try { await api(`/macs/${mac.id}`, 'DELETE'); }
        catch (error) {
            if (error.detail !== 'force') { explain(error); return; }
            const force = await confirm_(error.message, text('Dissocier quand même efface la clé sur ce PC : elle ne pourra plus servir. La ligne « zaalis » restera dans le fichier .ssh/authorized_keys du Mac jusqu’à ce que vous la retiriez.', 'Removing it anyway erases the key on this PC, so it can no longer be used. The “zaalis” line stays in the Mac’s .ssh/authorized_keys until you delete it.'), text('Dissocier quand même', 'Remove anyway'));
            if (!force) return;
            await attempt(() => api(`/macs/${mac.id}?force=1`, 'DELETE'));
        }
        await attempt(refresh);
    }

    function field(label, control, hint) { const row = node('label', 'mac-field'); row.append(node('span', '', label), control); if (hint) row.append(node('small', '', hint)); return row; }
    function drawRules(settings) {
        rules.replaceChildren();
        const when = node('select', 'mac-select'), limit = node('input', 'mac-input');
        for (const [value, label] of [['auto', text('Automatique : quand le projet a changé', 'Automatic: when the project changed')], ['ask', text('Me demander à chaque changement', 'Ask me at each change')], ['manual', text('Seulement quand je clique', 'Only when I click')]]) { const option = node('option', '', label); option.value = value; when.append(option); }
        when.value = settings.trigger; limit.type = 'number'; limit.min = '1'; limit.max = '720'; limit.value = settings.limit;
        const save = values => attempt(async () => { await api('/settings', 'PUT', values); await refresh(); });
        when.addEventListener('change', () => save({ trigger: when.value })); limit.addEventListener('change', () => save({ limit: Number(limit.value) }));
        rules.append(field(text('Déclenchement', 'When to build'), when, text('Après 30 secondes sans modification, une seule fois par état du projet, et jamais sans votre accord.', 'After 30 seconds without a change, once for each state of the project, and never without your approval.')),
            field(text('Durée maximale (minutes)', 'Longest build (minutes)'), limit, text('Une compilation bloquée est arrêtée après ce délai.', 'A build that hangs is stopped after this time.')));
        if (view()?.project?.allowed) rules.append(button(text('Retirer mes accords pour ce projet', 'Withdraw my approvals for this project'), () => attempt(async () => { await api('/project/approvals?root=' + encodeURIComponent(view().project.root), 'DELETE'); await refresh(); })));
    }
    let drawn = '';
    function draw(data) {
        const key = JSON.stringify([data.links, data.macs, data.settings, data.project?.allowed, seen, state.language]); if (key === drawn || rules.contains(document.activeElement)) return; drawn = key;
        drawHero(data); drawPaths(data);
        list.replaceChildren(...data.macs.map(card)); drawRules(data.settings);
        add.hidden = !data.macs.length && !!seen[0];
        add.textContent = data.macs.length ? text('Associer un autre Mac', 'Add another Mac') : text('Associer un Mac', 'Add a Mac');
    }
    onChange(draw);

    // While this page is on screen: a cable plugged in shows up by itself.
    async function look() {
        if (scanning || !pane.checkVisibility() || wizard.open) return;
        scanning = true;
        try {
            const data = await refresh();
            seen = data.macs.length ? [] : (await api('/scan')).machines.filter(item => item.sshPort || item.assistantPort);
            draw(view());
        } catch { /* the next turn tries again */ } finally { scanning = false; }
    }
    setInterval(look, 4000);
    new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) look(); }).observe(pane);

    // ---- small questions ----------------------------------------------------
    function confirm_(title, message, label) {
        return new Promise(resolve => {
            const box = own(node('dialog', 'ui-palette mac-question')), line = node('div', 'ui-approval-actions'); let answer = false;
            const yes = button(label, () => { answer = true; box.close(); }, 'ui-button mac-primary'); line.append(button(text('Annuler', 'Cancel'), () => box.close()), yes);
            box.append(node('h2', '', title), node('p', '', message), line); box.setAttribute('aria-label', title); document.body.append(box);
            box.addEventListener('close', () => { box.remove(); resolve(answer); }); box.showModal(); yes.focus();
        });
    }

    // ---- association --------------------------------------------------------
    const wizard = own(node('dialog', 'ui-palette mac-question mac-wizard')); wizard.setAttribute('aria-labelledby', 'mac-wizard-title'); document.body.append(wizard);
    const pages = {};
    let leave = () => {};
    wizard.addEventListener('close', () => { leave(); leave = () => {}; });
    function page(title, ...content) {
        const heading = node('h2', '', title), end = button('', () => wizard.close(), 'mac-close'), top = node('header', 'mac-head'); heading.id = 'mac-wizard-title';
        end.innerHTML = window.ZaalisMacBuild.svg('<path d="M6 6l12 12M18 6 6 18"/>', 16); end.setAttribute('aria-label', text('Fermer', 'Close'));
        top.append(heading, end); wizard.replaceChildren(top, ...content); if (!wizard.open) wizard.showModal();
    }
    function open() { leave(); leave = () => {}; if (pages.assistant) pages.assistant(); else manual(); }

    // Without the assistant: « Session à distance » by hand, then the password once.
    function manual() {
        leave(); leave = () => {};
        const found = node('div', 'mac-found'), form = node('form', 'mac-form');
        const address = node('input', 'mac-input'); address.placeholder = 'MonMac.local'; address.required = true; address.autocomplete = 'off'; address.spellcheck = false;
        const next = node('button', 'ui-button mac-primary', text('Continuer', 'Continue')); next.type = 'submit';
        const again = button(text('Chercher à nouveau', 'Search again'), search);
        const steps = node('ol', 'mac-steps');
        for (const step of [text('Sur le Mac, ouvrez Réglages Système → Général → Partage.', 'On the Mac, open System Settings → General → Sharing.'), text('Activez « Session à distance ».', 'Turn on “Remote Login”.'), text('Choisissez votre Mac ci-dessous, ou écrivez son adresse.', 'Pick your Mac below, or type its address.')]) steps.append(node('li', '', step));
        form.append(field(text('Adresse du Mac', 'Address of the Mac'), address), next);
        form.addEventListener('submit', event => { event.preventDefault(); next.disabled = true; attempt(() => identify({ address: address.value.trim(), host: address.value.trim() })).finally(() => { next.disabled = false; }); });
        async function search() {
            again.disabled = true; found.replaceChildren(node('p', 'form-hint', text('Recherche sur le réseau…', 'Searching the network…')));
            try {
                const { machines } = await api('/scan');
                const macs = machines.filter(item => item.sshPort && item.addresses.length);
                found.replaceChildren(...(macs.length ? macs.map(item => button([item.name, way(item.link, item.speed) || item.host].join(' — '), () => attempt(() => identify({ address: item.addresses[0], port: item.sshPort, host: item.host, name: item.name })), 'ui-button mac-found-item')) : [node('p', 'form-hint', text('Aucun Mac trouvé. Vérifiez « Session à distance » et le réseau, ou écrivez l’adresse.', 'No Mac found. Check “Remote Login” and the network, or type the address.'))]));
            } catch (error) { found.replaceChildren(node('p', 'mac-problem', error.message)); }
            finally { again.disabled = false; }
        }
        page(text('Associer un Mac', 'Add a Mac'), steps, found, again, form);
        search();
    }
    async function identify(target) {
        const seen = await api('/inspect', 'POST', target);
        const form = node('form', 'mac-form'), user = node('input', 'mac-input'), password = node('input', 'mac-input'), sure = node('input'), result = node('p', 'mac-problem'); result.setAttribute('role', 'status');
        user.required = true; user.autocomplete = 'off'; user.spellcheck = false; user.placeholder = 'marie';
        password.type = 'password'; password.required = true; password.autocomplete = 'off'; sure.type = 'checkbox'; sure.required = true;
        const check = node('label', 'mac-check'); check.append(sure, node('span', '', text('C’est bien mon Mac.', 'This is my Mac.')));
        const send = node('button', 'ui-button mac-primary', text('Associer', 'Add')); send.type = 'submit';
        const help = node('details'); help.append(node('summary', '', text('Comment vérifier l’empreinte ?', 'How do I check the fingerprint?')), node('p', 'form-hint', text('Sur un réseau que vous seul utilisez, vérifiez surtout le nom du Mac. Pour comparer l’empreinte, ouvrez Terminal sur le Mac et lancez la commande ci-dessous : elle doit afficher la même suite de caractères.', 'On a network only you use, checking the Mac’s name is what matters. To compare the fingerprint, open Terminal on the Mac and run the command below: it must print the same characters.')), node('pre', 'approval-content', 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'));
        form.append(node('p', '', text('Empreinte de cette machine :', 'Fingerprint of this machine:')), node('pre', 'approval-content', seen.fingerprint), help, check,
            field(text('Nom de votre compte sur le Mac', 'Your account name on the Mac'), user, text('Le nom court, affiché dans Réglages Système → Général → Partage → Session à distance, après « ssh » et avant « @ ».', 'The short name, shown in System Settings → General → Sharing → Remote Login, after “ssh” and before “@”.')),
            field(text('Mot de passe de ce compte', 'Password of this account'), password, text('Demandé une seule fois. Il n’est ni enregistré, ni écrit dans un journal, ni envoyé à une IA.', 'Asked only once. It is not saved, not written to any log, and never sent to an AI.')), result, send);
        form.addEventListener('submit', async event => {
            event.preventDefault(); send.disabled = true; result.textContent = text('Association en cours…', 'Adding…');
            const secret = password.value; password.value = '';
            try { done(await api('/macs', 'POST', { ...target, user: user.value.trim(), password: secret, hostKey: seen.hostKey })); }
            catch (error) { result.textContent = `${error.message} ${error.fix || ''}`; password.focus(); }
            finally { send.disabled = false; }
        });
        page(target.name || target.address, form); user.focus();
    }
    function done(mac) {
        leave(); leave = () => {};
        attempt(refresh);
        page(text('Mac associé', 'Mac added'), node('p', '', text(`${mac.name} est prêt. Ouvrez un projet puis cliquez sur « Compiler ».`, `${mac.name} is ready. Open a project, then click “Build”.`)), card(mac), button(text('Fermer', 'Close'), () => wizard.close(), 'ui-button mac-primary'));
    }

    window.ZaalisMacAssociation = { pages, page, manual, done, field, onLeave: work => { leave = work; } };
    attempt(refresh);
})();
