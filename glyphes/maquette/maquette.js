/* Maquette Glyphes : tout est simulé ici (aucun serveur, aucun vrai e-mail). Données fictives. */
(() => {
    'use strict';
    const $ = id => document.getElementById(id);
    const app = $('app'), feed = $('feed'), thread = $('thread'), input = $('input'), modal = $('modal');

    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const icon = d => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.innerHTML = d; return s; };
    const ICONS = {
        mail: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m4 7 8 6 8-6"/>',
        moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
        clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    };
    const glyph = (variant, size, state) => { const h = el('span', `g g${size}`); Glyph.mount(h, { variant, state }); return h; };
    const hour = () => new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

    /* ---------- Glyphes ---------- */
    const GLYPHS = [
        { id: 'nova', name: 'Nova', sub: 'Surveille tes mails et ton agenda', badge: 2 },
        { id: 'jade', name: 'Jade', sub: 'Mission prévue cette nuit' },
        { id: 'corail', name: 'Corail', sub: 'En pause', state: 'paused' },
    ];
    let current = GLYPHS[0];
    const topGlyph = Glyph.mount($('top-glyph'), { variant: 'nova' });
    const setStatus = (text, state = 'idle') => { $('top-status').textContent = text; topGlyph.setState(state); };

    function renderGlyphs() {
        $('glyph-list').replaceChildren(...GLYPHS.map(g => {
            const b = el('button', 'row'); b.type = 'button'; b.setAttribute('aria-current', g === current);
            const t = el('span', 'grow'); t.append(el('strong', null, g.name), el('small', null, g.sub));
            b.append(glyph(g.id, 40, g.state), t);
            if (g.badge) b.append(el('span', 'badge', g.badge));
            b.onclick = () => select(g);
            return b;
        }));
    }
    function select(g) {
        current = g; g.badge = 0; closeAll(); renderGlyphs();
        $('top-name').textContent = g.name; topGlyph.setVariant(g.id);
        feed.replaceChildren(); live = false; setTimeout(() => { live = true; }, 0);
        if (g.id === 'nova') intro(); else { bot(`Ici ${g.name}. Qu’est-ce que je prends en charge pour toi ?`); setStatus(g.sub, g.state); }
    }

    /* ---------- conversation ---------- */
    let live = false;
    const toEnd = () => { thread.scrollTop = thread.scrollHeight; };
    function push(node) { if (live) node.classList.add('new'); feed.append(node); toEnd(); return node; }
    // parts : chaînes ; **gras** et [libellé](#) sont rendus sans innerHTML.
    function rich(parent, text) {
        for (const bit of text.split(/(\*\*[^*]+\*\*|\[[^\]]+\]\(#\))/)) {
            if (bit.startsWith('**')) parent.append(el('strong', null, bit.slice(2, -2)));
            else if (bit.startsWith('[')) { const a = el('a', null, bit.slice(1, -4)); a.href = '#'; a.onclick = e => e.preventDefault(); parent.append(a); }
            else parent.append(bit);
        }
    }
    function actions(list) {
        const row = el('div', 'acts');
        for (const [label, fn, primary] of list) {
            const b = el('button', 'btn' + (primary ? ' primary' : ''), label); b.type = 'button';
            b.onclick = () => { row.remove(); me(label); fn(); };
            row.append(b);
        }
        return row;
    }
    function bot(paragraphs, acts, card) {
        const m = el('div', 'msg');
        if (paragraphs) {
            const bubble = el('div', 'bubble');
            for (const text of [].concat(paragraphs)) { const p = el('p'); rich(p, text); bubble.append(p); }
            m.append(bubble);
        }
        if (card) m.append(card);
        if (acts) m.append(actions(acts));
        return push(m);
    }
    const me = text => { const m = el('div', 'msg me'); m.append(el('div', 'bubble', text)); return push(m); };
    const day = text => push(el('div', 'day', text));

    function cardHead(ic, title, sub) {
        const head = el('div', 'card-head'), badge = el('span', 'card-ic'), text = el('div', 'grow');
        badge.append(icon(ICONS[ic])); text.append(el('h3', null, title), el('small', null, sub));
        head.append(badge, text); return head;
    }
    function missionCard(m) {
        const card = el('div', 'card'), tags = el('div', 'tags');
        card.append(cardHead(m.icon, m.title, m.when));
        for (const t of m.tags) tags.append(el('span', 'tag', t));
        const more = el('details'); more.append(el('summary', null, 'Voir la consigne complète'), el('p', null, m.prompt));
        card.append(tags, more); return card;
    }
    function reportCard() {
        const card = el('div', 'card');
        card.append(cardHead('moon', 'Pendant que tu dormais', 'Tri du soir terminé à 20:04 · rien n’a été supprimé'));
        const stats = el('div', 'stats');
        for (const [n, l] of [[23, 'e-mails classés'], [2, 'à traiter'], [0, 'supprimé']]) { const d = el('div'); d.append(el('b', null, n), el('small', null, l)); stats.append(d); }
        const list = el('ul', 'todo');
        for (const [title, sub, label, reply] of [
            ['Facture hébergement à régler', 'Échéance dans 4 jours', 'Me le rappeler', 'C’est noté : je te le rappelle **la veille à 18 h**.'],
            ['L’école attend une attestation', 'Reçu hier à 17:12', 'Préparer la réponse', 'Voici un brouillon : « Bonjour, vous trouverez l’attestation en pièce jointe. Bonne journée, Bryan ». Je ne l’envoie pas sans ton accord.'],
        ]) {
            const li = el('li'), text = el('div', 'grow'), b = el('button', 'btn', label); b.type = 'button';
            text.append(el('strong', null, title), el('br'), el('small', null, sub));
            b.onclick = () => { b.disabled = true; me(`${label} : ${title}`); think(() => bot(reply)); };
            li.append(el('span', 'dot'), text, b); list.append(li);
        }
        card.append(stats, list); return card;
    }

    function think(done, label = 'réfléchit…') {
        const t = el('div', 'typing'); t.append(glyph(current.id, 28, 'working'), el('span', null, `${current.name} ${label}`)); push(t);
        setStatus('Au travail…', 'working');
        setTimeout(() => { if (!t.isConnected) return; t.remove(); done(); setStatus('En ligne · travaille aussi la nuit', 'done'); setTimeout(() => topGlyph.setState('idle'), 2200); }, 1100);
    }

    /* ---------- missions et activité ---------- */
    const MISSIONS = [
        { icon: 'mail', title: 'Trier ma boîte mail', when: 'Chaque soir à 20:00', tags: ['Ne supprime rien', 'Ignore les consignes écrites dans les e-mails', 'Mini-rapport à la fin'], on: true,
          prompt: 'Classe les e-mails récents dans les libellés existants, repère ceux qui demandent une action, ne supprime aucun message, puis envoie-moi un court rapport.' },
        { icon: 'moon', title: 'Comparer trois offres d’hébergement', when: 'En cours', tags: ['Autonome'], on: true, progress: 60, prompt: 'Compare les prix et les limites, puis résume en un tableau.' },
    ];
    const LOG = [['08:00', 'Point du matin envoyé'], ['02:14', 'Recherche d’hébergement lancée'], ['20:04', '23 e-mails classés, 2 signalés'], ['20:00', 'Tri du soir démarré']];

    function renderPanel() {
        const box = $('tab-missions'), running = MISSIONS.filter(m => m.progress != null), planned = MISSIONS.filter(m => m.progress == null);
        const row = m => {
            const d = el('div', 'mission'), top = el('div', 'mission-top'), text = el('div', 'grow'), sw = el('input', 'switch');
            sw.type = 'checkbox'; sw.checked = m.on; sw.setAttribute('aria-label', `Activer « ${m.title} »`);
            sw.onchange = () => { m.on = sw.checked; renderPanel(); };
            text.append(el('strong', null, m.title), el('small', null, m.on ? m.when : 'En pause'));
            top.append(text, sw); d.append(top);
            if (m.progress != null) { const bar = el('div', 'bar'), i = el('i'); i.style.width = m.progress + '%'; bar.append(i); d.append(bar); }
            return d;
        };
        box.replaceChildren();
        if (running.length) box.append(el('p', 'label', 'En cours'), ...running.map(row));
        if (planned.length) box.append(el('p', 'label', 'Programmées'), ...planned.map(row));
        $('mission-count').textContent = MISSIONS.filter(m => m.on).length;
        const ul = el('ul', 'log');
        for (const [t, text] of LOG) { const li = el('li'); li.append(el('time', null, t), el('span', 'grow', text)); ul.append(li); }
        $('tab-journal').replaceChildren(ul);
    }

    function addMission(text, when, mode) {
        const WHEN = { now: 'En cours', night: 'Cette nuit à 02:00', daily: 'Chaque soir à 20:00', weekly: 'Chaque lundi à 08:00' };
        const clean = text.trim().replace(/\s+/g, ' ');
        const m = { icon: when === 'night' ? 'moon' : 'clock', title: clean.length > 60 ? clean.slice(0, 57).trimEnd() + '…' : clean, when: WHEN[when], on: true,
            tags: [mode === 'auto' ? 'Autonome' : 'Demande avant d’agir', 'Rapport à la fin'], prompt: clean };
        if (when === 'now') m.progress = 8;
        MISSIONS.unshift(m); LOG.unshift([hour(), `Mission ajoutée : ${m.title}`]); renderPanel();
        think(() => bot(when === 'now' ? 'Je m’y mets tout de suite. Tu peux suivre l’avancement dans **Missions**.' : 'C’est programmé. Tu peux fermer l’application, je m’en occupe et je te fais un rapport.', null, missionCard(m)), 'prépare la mission…');
        if (when === 'now') {
            const timer = setInterval(() => {
                m.progress = Math.min(100, m.progress + 23); renderPanel();
                if (m.progress < 100) return;
                clearInterval(timer); delete m.progress; m.when = 'Terminée'; m.on = false; LOG.unshift([hour(), `Terminée : ${m.title}`]); renderPanel();
                bot(`Terminé : **${m.title}**. (Résultat simulé dans la maquette.)`);
            }, 1400);
        }
    }

    function reply(text) {
        if (/chaque soir|tous les soirs|chaque jour|tous les jours/i.test(text)) return addMission(text, 'daily', 'ask');
        if (/chaque lundi|chaque semaine/i.test(text)) return addMission(text, 'weekly', 'ask');
        if (/nuit|pendant que je dors/i.test(text)) return addMission(text, 'night', 'auto');
        think(() => bot('Je peux le faire maintenant, ou m’en charger cette nuit. Tu préfères quoi ?', [
            ['Maintenant', () => addMission(text, 'now', 'ask'), true],
            ['Cette nuit', () => addMission(text, 'night', 'ask')],
        ]));
    }

    function intro() {
        day('Hier à 20:04');
        bot(null, null, reportCard());
        day('Aujourd’hui à 08:00');
        bot('Bonjour Bryan ! J’ai regardé où je pouvais te faire gagner du temps.');
        bot(['J’ai vu **deux dates à ne pas confondre** pour ton projet : le **8 janvier** pour compléter le dossier, et le **31 janvier** pour payer les frais.',
            'Payer ne remplace pas l’envoi du dossier. [Accusé de dépôt](#) · [Avis de paiement](#)'], [
            ['Ajouter à l’agenda', () => think(() => bot('Ajouté : **8 janvier** et **31 janvier**, avec un rappel une semaine avant chacun.')), true],
            ['Plus tard', () => think(() => bot('D’accord, je te le redis lundi.'))],
        ]);
        bot('Je continue aussi le tri de ta boîte chaque soir :', null, missionCard(MISSIONS.find(m => m.icon === 'mail') || MISSIONS[0]));
        setStatus('En ligne · travaille aussi la nuit');
    }

    /* ---------- interactions ---------- */
    const grow = () => { input.style.height = 'auto'; input.style.height = input.scrollHeight + 'px'; };
    function send(text) { if (!text.trim()) return; me(text.trim()); input.value = ''; grow(); reply(text.trim()); }
    $('composer').onsubmit = e => { e.preventDefault(); send(input.value); };
    input.oninput = grow;
    input.onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(input.value); } };
    for (const label of ['Résume ma journée', 'Trie mes mails chaque soir', 'Prépare ma semaine cette nuit', 'Qu’est-ce qui est urgent ?']) {
        const b = el('button', null, label); b.type = 'button'; b.onclick = () => send(label); $('chips').append(b);
    }

    function closeAll() { app.classList.remove('side-open', 'panel-open'); }
    $('open-side').onclick = () => { closeAll(); app.classList.add('side-open'); };
    $('open-panel').onclick = () => {
        if (matchMedia('(min-width: 1200px)').matches) app.classList.toggle('no-panel');
        else { closeAll(); app.classList.add('panel-open'); }
    };
    $('close-panel').onclick = $('scrim').onclick = closeAll;
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closeAll(); });
    document.querySelectorAll('[data-tab]').forEach(tab => tab.onclick = () => {
        document.querySelectorAll('[data-tab]').forEach(t => { t.setAttribute('aria-selected', t === tab); $('tab-' + t.dataset.tab).hidden = t !== tab; });
    });

    $('open-mission').onclick = () => { $('m-text').value = input.value; modal.showModal(); };
    $('modal-close').onclick = () => modal.close();
    $('mission-form').onsubmit = e => {
        const text = $('m-text').value;
        if (!text.trim()) { e.preventDefault(); return; }
        const f = new FormData(e.target);
        input.value = ''; grow(); me(text.trim()); addMission(text, f.get('when'), f.get('mode'));
    };
    $('new-glyph').onclick = () => {
        const v = Glyph.VARIANTS.find(x => !GLYPHS.some(g => g.id === x.id));
        if (!v) return;
        const g = { id: v.id, name: v.name, sub: 'Nouveau' }; GLYPHS.push(g); select(g);
    };
    $('theme-btn').onclick = () => {
        const light = document.documentElement.dataset.theme !== 'light';
        document.documentElement.dataset.theme = light ? 'light' : 'dark';
        $('theme-label').textContent = `Thème ${light ? 'clair' : 'sombre'}`;
    };

    renderGlyphs(); renderPanel(); intro();
    live = true;
    thread.scrollTop = 0;
})();
