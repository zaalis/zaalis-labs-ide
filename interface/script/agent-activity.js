/* Durable view model for native root agents and delegated children. */
(() => {
    'use strict';
    const terminal = state => ['done', 'failed', 'cancelled'].includes(state);
    const stateName = value => typeof value === 'string' ? value : value?.state;
    function update(agents, frame, sessionId, now = Date.now()) {
        const id = String(frame.agent_id || frame.agentId || frame.agent?.id || '');
        if (!id) return;
        let agent = agents.find(item => item.id === id && item.sessionId === sessionId);
        if (!agent && ['agent_spawned', 'agent_state_changed', 'agent_state'].includes(frame.type)) {
            agent = { id, sessionId, label: 'Assistant', state: 'pending', startedAt: new Date(now).toISOString(), report: '' };
            agents.push(agent);
        }
        if (!agent) return;
        if (frame.type === 'agent_spawned') {
            const node = frame.agent;
            agent.parentId = node.parent_id || null;
            agent.role = node.role?.name || '';
            agent.dependsOn = Array.isArray(node.depends_on) ? node.depends_on.map(String) : [];
            agent.label = node.role?.label || node.role?.name || (agent.parentId ? 'Sous-agent' : 'Assistant');
            agent.objective = node.objective || '';
            agent.state = stateName(node.state) || agent.state;
            if (node.started_at_ms || node.created_at_ms) agent.startedAt = new Date(node.started_at_ms || node.created_at_ms).toISOString();
            if (node.finished_at_ms) agent.finishedAt = new Date(node.finished_at_ms).toISOString();
            if (node.state?.error) agent.error = node.state.error;
        }
        if (frame.state) {
            agent.state = stateName(frame.state) || agent.state;
            if (frame.state.error) agent.error = frame.state.error;
        }
        if (frame.type === 'text_delta') agent.report = (agent.report + (frame.text || '')).slice(-100000);
        if (frame.type === 'agent_completed') { agent.state = 'done'; agent.report = frame.report?.summary || agent.report; }
        if (frame.type === 'agent_failed') { agent.state = 'failed'; agent.error = frame.error || frame.message; }
        if (frame.type === 'agent_cancelled') agent.state = 'cancelled';
        if (terminal(agent.state)) agent.finishedAt ||= new Date(now).toISOString();
        else delete agent.finishedAt;
        return agent;
    }
    function groups(agents) {
        const children = agents.filter(agent => agent.parentId || agent.teamWorker);
        const recent = list => [...list].sort((a, b) => Date.parse(b.finishedAt || b.startedAt) - Date.parse(a.finishedAt || a.startedAt));
        return { active: recent(children.filter(agent => !terminal(agent.state))), completed: recent(children.filter(agent => terminal(agent.state))), roots: agents.filter(agent => !agent.parentId && !agent.teamWorker) };
    }
    function age(value, english, now = Date.now()) {
        const seconds = Math.max(0, Math.floor((now - Date.parse(value)) / 1000));
        if (!Number.isFinite(seconds) || seconds < 60) return english ? 'just now' : 'à l’instant';
        const amount = seconds < 3600 ? Math.floor(seconds / 60) : seconds < 86400 ? Math.floor(seconds / 3600) : Math.floor(seconds / 86400);
        const unit = seconds < 3600 ? 'min' : seconds < 86400 ? 'h' : english ? 'd' : 'j';
        return english ? `${amount} ${unit} ago` : `il y a ${amount} ${unit}`;
    }
    function duration(ms, english) {
        const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
        const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
        if (h) return `${h} h ${String(m).padStart(2, '0')} min`;
        if (m) return `${m} min ${String(s).padStart(2, '0')} s`;
        return english ? `${s} s` : `${s} s`;
    }
    // Background jobs (builds, dev servers, watchers) the agent started with
    // the `process` tool: named, timed, and stoppable from here.
    function renderProcesses(pane, processes, { el, text, kill }) {
        const section = el('section', 'ws-agent-group ws-process-group');
        const running = processes.filter(item => item.running);
        section.setAttribute('aria-label', text('Tâches en arrière-plan', 'Background tasks'));
        section.append(el('h3', 'ws-agent-group-title', `${text('Tâches en arrière-plan', 'Background tasks')} · ${running.length}`));
        const sorted = [...processes].sort((a, b) => (b.running - a.running) || String(b.process_id).localeCompare(String(a.process_id)));
        for (const item of sorted.slice(0, 30)) {
            const row = el('div', `ws-process-row ${item.running ? 'is-running' : 'is-finished'}`);
            row.setAttribute('data-process', String(item.process_id));
            const dot = el('span', 'ws-process-dot'); dot.setAttribute('aria-hidden', 'true');
            const body = el('div', 'ws-process-body');
            const name = item.label || String(item.command || '').split(/\s+/).slice(0, 3).join(' ') || item.process_id;
            body.append(el('strong', 'ws-process-name', name));
            const command = el('code', 'ws-process-command', String(item.command || '')); command.title = String(item.command || '');
            body.append(command);
            const status = item.running
                ? text('En cours', 'Running')
                : (item.exit_code === 0 ? text('Terminé', 'Done') : `${text('Arrêté', 'Stopped')}${item.exit_code != null ? ` (code ${item.exit_code})` : ''}`);
            const meta = el('span', 'ws-process-meta', `${status} · ${duration(item.duration_ms, text(false, true))}`);
            row.append(dot, body, meta);
            if (item.running && kill) {
                const btn = el('button', 'ws-process-stop'); btn.type = 'button';
                btn.title = text('Arrêter cette tâche', 'Stop this task'); btn.setAttribute('aria-label', `${btn.title} : ${name}`);
                btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="1" y="1" width="10" height="10" rx="2" fill="currentColor"/></svg>';
                btn.addEventListener('click', () => { btn.disabled = true; kill(item); });
                row.append(btn);
            }
            section.append(row);
        }
        pane.append(section);
    }
    function render(pane, agents, { el, text, stop, processes = [], kill, open = [] }) {
        const expanded = new Set([...open, ...pane.querySelectorAll('details')].filter(item => item.open).map(item => item.getAttribute('data-agent-key')));
        pane.replaceChildren();
        const grouped = groups(agents);
        if (processes.length) renderProcesses(pane, processes, { el, text, kill });
        const labels = { pending: text('En attente', 'Queued'), queued: text('En attente', 'Queued'), running: text('En cours', 'Running'), waiting_permission: text('Autorisation requise', 'Approval required'), waiting_budget: text('Budget requis', 'Budget required'), blocked: text('En attente', 'Waiting'), done: text('Terminé', 'Done'), failed: text('Échec', 'Failed'), cancelled: text('Arrêté', 'Stopped') };
        function card(agent) {
            const item = el('details', 'ws-agent-run'), summary = el('summary');
            const key = `${agent.sessionId || ''}:${agent.id}`;
            item.setAttribute('data-agent-key', key); item.open = expanded.has(key);
            const icon = window.ZaalisAnts?.icon({ id: agent.id, lead: !(agent.parentId || agent.teamWorker), running: !terminal(agent.state), size: 30 }) || el('span', 'zant');
            const name = el('strong', 'ws-agent-name', agent.label);
            summary.append(icon, name, el('span', `ws-agent-status ws-status-${agent.state}`, labels[agent.state] || agent.state));
            const time = el('time', 'ws-agent-age', age(agent.finishedAt || agent.startedAt, text(false, true)));
            time.setAttribute('datetime', agent.finishedAt || agent.startedAt); summary.append(time); item.append(summary);
            if (agent.objective) item.append(el('p', 'ws-meta', agent.objective));
            if (agent.activity) item.append(el('p', 'ws-meta', agent.activity));
            if (agent.report) item.append(el('pre', 'ws-agent-report', agent.report));
            if (agent.error) item.append(el('p', 'ws-error', String(agent.error)));
            if (!terminal(agent.state)) {
                const cancel = el('button', 'ws-button', agent.parentId || agent.teamWorker ? text('Arrêter cet agent', 'Stop this agent') : text('Arrêter la session', 'Stop session'));
                cancel.type = 'button'; cancel.addEventListener('click', () => stop(agent)); item.append(cancel);
            }
            return item;
        }
        for (const [title, list, empty] of [
            [text('Actifs', 'Active'), grouped.active, text('Aucun sous-agent actif', 'No active subagents')],
            [text('Terminés', 'Completed'), grouped.completed, text('Aucun sous-agent terminé', 'No completed subagents')],
        ]) {
            const section = el('section', 'ws-agent-group'); section.setAttribute('aria-label', title);
            section.append(el('h3', 'ws-agent-group-title', `${title} · ${list.length}`));
            if (!list.length) section.append(el('p', 'ws-meta', empty));
            for (const agent of list) section.append(card(agent));
            pane.append(section);
        }
        if (grouped.roots.length) {
            const section = el('section', 'ws-agent-group'); section.append(el('h3', 'ws-agent-group-title', text('Assistant principal', 'Main assistant')));
            for (const agent of grouped.roots) section.append(card(agent)); pane.append(section);
        }
    }
    window.ZaalisAgentActivity = { update, groups, render, terminal, age, duration };
})();
