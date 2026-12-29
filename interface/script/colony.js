(() => {
    'use strict';
    const views = new WeakMap();
    const terminal = state => window.ZaalisAgentActivity.terminal(state);
    const sessions = new Map();

    // The panel is redrawn many times during a run. What did not change stays in
    // place: replacing it would restart the ants at their first step, lose the
    // click being made and move the reading position.
    const markupOf = node => node.outerHTML.replace(/ (?:datetime|open)="[^"]*"/g, '');
    function swap(contents, next) {
        const old = [...contents.children], fresh = [...next.children];
        const scrolls = new Map([...contents.querySelectorAll('[data-agent-key]')].map(card => [card.dataset.agentKey, card.querySelector('.ws-agent-report')?.scrollTop || 0]));
        fresh.forEach((node, index) => {
            const current = old[index];
            if (!current) contents.append(node);
            else if (markupOf(current) !== markupOf(node)) current.replaceWith(node);
        });
        for (const extra of old.slice(fresh.length)) extra.remove();
        for (const card of contents.querySelectorAll('[data-agent-key]')) {
            const report = card.querySelector('.ws-agent-report');
            if (report && scrolls.get(card.dataset.agentKey)) report.scrollTop = scrolls.get(card.dataset.agentKey);
        }
        // Every ant walks on the page's clock: one that was redrawn carries on
        // in step instead of starting again.
        for (const ant of contents.querySelectorAll('.zant.is-walking')) {
            for (const animation of ant.getAnimations?.({ subtree: true }) || []) animation.startTime = 0;
        }
    }

    function record(conversation, frame, sessionId) {
        if (!sessionId) return;
        if (!sessions.has(sessionId)) sessions.set(sessionId, new Map());
        const segments = sessions.get(sessionId);
        if (frame.type === 'segment_started' && frame.segment?.id) {
            segments.set(frame.segment.id, String(frame.segment.agent_id || ''));
            return;
        }
        if (frame.type === 'segment_completed') { segments.delete(frame.segment_id); return; }
        if (['turn_completed', 'done', 'error'].includes(frame.type)) sessions.delete(sessionId);
        const supported = ['agent_spawned', 'agent_completed', 'agent_cancelled', 'agent_failed', 'tool_started', 'permission_requested'];
        if (!supported.includes(frame.type)) return;
        const agentId = String(frame.agent_id || frame.agent?.id || segments.get(frame.segment_id) || '');
        const agent = conversation.agentRuns?.find(item => item.id === agentId && item.sessionId === sessionId);
        if (agent && frame.type === 'tool_started') agent.activity = String(frame.title || frame.tool || '').slice(0, 200);
        const journal = (conversation.colonyJournal ||= []);
        if (frame.type === 'agent_spawned' && journal.some(entry => entry.type === frame.type && entry.sessionId === sessionId && entry.agentId === agentId)) return;
        journal.push({
            type: frame.type, sessionId, agentId, time: Date.now(),
            agent: agent?.label || frame.agent?.role?.label || '',
            message: String(frame.agent?.objective || frame.report?.summary || frame.error || frame.title || frame.summary || '').slice(0, 2000)
        });
        if (journal.length > 200) journal.splice(0, journal.length - 200);
    }

    function render(pane, conversation, options) {
        const { el, text } = options;
        const L = text;
        let view = views.get(pane);
        if (!view) {
            const head = el('div', 'colony-head'), title = el('h2'), status = el('span', 'colony-status');
            const tabs = el('div', 'colony-tabs');
            const filter = el('input', 'colony-filter');
            filter.type = 'search';
            filter.addEventListener('input', () => render(pane, view.conversation, view.options));
            const body = el('div', 'colony-content');
            head.append(title, status);
            pane.replaceChildren(head, tabs, filter, body);
            view = { title, status, tabs, filter, body, tab: 'overview', buttons: new Map() };
            for (const key of ['overview', 'board', 'members', 'map']) {
                const button = el('button'); button.type = 'button';
                button.onclick = () => { view.tab = key; filter.value = ''; render(pane, view.conversation, view.options); };
                tabs.append(button); view.buttons.set(key, button);
            }
            views.set(pane, view);
        }
        if (view.conversation?.id !== conversation?.id) { view.tab = 'overview'; view.filter.value = ''; }
        Object.assign(view, { conversation, options });
        const runs = conversation?.agentRuns || [];
        const session = runs.at(-1)?.sessionId;
        const current = runs.filter(agent => agent.sessionId === session);
        const coordinator = current.find(agent => agent.role === 'lead');
        const agents = current.map(agent => {
            const teamWorker = !agent.parentId && agent.id !== coordinator?.id && Boolean(coordinator)
                && (agent.role?.startsWith('worker_') || coordinator.dependsOn?.includes(agent.id));
            return { ...agent, teamWorker, galleryParent: agent.parentId || (teamWorker ? coordinator.id : null) };
        });
        const workers = agents.filter(agent => agent.galleryParent);
        const done = workers.filter(agent => agent.state === 'done').length;
        const live = agents.some(agent => !terminal(agent.state));
        const journal = (conversation?.colonyJournal || []).filter(entry => entry.sessionId === session || !session);
        view.title.textContent = conversation?.title || L('Une nouvelle mission', 'A new mission');
        view.status.textContent = live ? L('En cours', 'Live') : agents.length ? L('Mission close', 'Run closed') : L('Prête', 'Ready');
        view.status.classList.toggle('is-live', live);
        const names = { overview: L('Aperçu', 'Overview'), board: L('Journal', 'Journal'), members: L('Équipe', 'Team'), map: L('Galeries', 'Tunnels') };
        for (const [key, button] of view.buttons) {
            if (button.textContent !== names[key]) button.textContent = names[key];
            button.setAttribute('aria-pressed', String(key === view.tab));
        }
        view.filter.hidden = !['board', 'members'].includes(view.tab);
        view.filter.placeholder = view.tab === 'board' ? L('Rechercher dans le journal', 'Search the journal') : L('Rechercher une fourmi', 'Search the team');
        view.filter.setAttribute('aria-label', view.filter.placeholder);
        const query = view.filter.value.trim().toLocaleLowerCase();
        const matches = (...values) => values.some(value => String(value || '').toLocaleLowerCase().includes(query));
        const contents = el('div');
        const show = () => swap(view.body, contents);
        const empty = label => contents.append(el('p', 'colony-empty', label));
        if (view.tab === 'members') {
            const open = [...view.body.querySelectorAll('details[data-agent-key]')].filter(item => item.open).map(item => item.dataset.agentKey);
            window.ZaalisAgentActivity.render(contents, agents.filter(agent => matches(agent.label, agent.objective, agent.activity)), { ...options, open });
            show();
            return;
        }
        // Pixel ants: the coordinator is the winged queen; a working ant walks.
        const ant = (agent, size = 34, id = agent?.id) => window.ZaalisAnts.icon({
            id, size, lead: !agent?.galleryParent,
            running: Boolean(agent) && !terminal(agent.state), className: 'colony-ant',
        });
        if (view.tab === 'board') {
            const labels = {
                agent_spawned: L('Mission attribuée', 'Mission assigned'), agent_completed: L('Mission terminée', 'Mission completed'),
                agent_failed: L('Échec', 'Failed'), agent_cancelled: L('Mission arrêtée', 'Mission stopped'),
                tool_started: L('Action lancée', 'Action started'), permission_requested: L('Autorisation demandée', 'Approval requested')
            };
            const entries = journal.filter(item => matches(item.agent, item.message, labels[item.type]));
            if (!entries.length) empty(L('Aucune entrée dans le journal.', 'No matching journal entries.'));
            const list = el('ol', 'colony-journal');
            for (const entry of [...entries].reverse()) {
                const item = el('li');
                const heading = el('div', 'colony-entry-head');
                const author = agents.find(agent => agent.id === entry.agentId);
                const face = window.ZaalisAnts.icon({ id: entry.agentId, lead: !author?.galleryParent, size: 22 });
                heading.append(face, el('strong', '', entry.agent || L('Fourmilière', 'Ant colony')),
                    el('span', '', labels[entry.type]), el('time', '', new Date(entry.time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })));
                item.append(heading);
                if (entry.message) item.append(el('p', '', entry.message));
                list.append(item);
            }
            contents.append(list);
            show();
            return;
        }
        function tunnels(nodes) {
            const graph = el('ul', 'colony-tunnels');
            const visited = new Set();
            function chamber(agent) {
                const item = el('li');
                visited.add(agent.id);
                const card = el('div', 'colony-chamber');
                card.dataset.state = agent.state;
                card.append(ant(agent), el('strong', '', agent.label), el('small', '', (terminal(agent.state) ? agent.objective : agent.activity || agent.objective) || ''));
                item.append(card);
                const children = nodes.filter(child => child.galleryParent === agent.id && !visited.has(child.id));
                if (children.length) {
                    const branch = el('ul', 'colony-branch');
                    for (const child of children) if (!visited.has(child.id)) branch.append(chamber(child));
                    item.append(branch);
                }
                return item;
            }
            for (const agent of nodes.filter(agent => !agent.galleryParent)) graph.append(chamber(agent));
            for (const agent of nodes) if (!visited.has(agent.id)) graph.append(chamber(agent));
            return graph;
        }
        if (view.tab === 'map') {
            if (!agents.length) empty(L('Les galeries apparaîtront au démarrage de la mission.', 'Tunnels appear once the run starts.'));
            else contents.append(tunnels(agents));
            show();
            return;
        }
        const summary = el('section', 'colony-summary');
        summary.append(ant(agents.find(agent => !agent.galleryParent), 52), el('h3', '', live ? L('La colonie est en mouvement', 'The colony is at work') :
            agents.length ? L('Bilan de la mission', 'Mission summary') : L('Confiez une mission à la colonie', 'Give the colony a mission')));
        if (!agents.length) summary.append(el('p', '', L('Choisissez votre équipe sous le chat, puis envoyez votre mission.', 'Choose your team below the chat, then send your mission.')));
        else {
            const stats = el('div', 'colony-stats');
            for (const [value, label] of [[agents.length, L('Membres', 'Members')], [done, L('Missions terminées', 'Completed')], [journal.length, L('Événements', 'Events')]]) {
                const stat = el('div'); stat.append(el('strong', '', value), el('span', '', label)); stats.append(stat);
            }
            summary.append(stats);
        }
        contents.append(summary);
        if (agents.length) contents.append(tunnels(agents));
        show();
    }
    window.ZaalisColony = { record, render };
})();
