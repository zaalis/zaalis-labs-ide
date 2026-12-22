// ==========================================================
//  AGENTS MODE - MULTI AI
// ==========================================================
// The checked, visible members of the team, in list order. Each one keeps its
// own card so that duplicates of a provider stay distinct.
function activeTeamMembers() {
    const members = [];
    $$('.agent-check:checked').forEach(cb => {
        const card = cb.closest('.agent-card');
        if (!card || card.dataset.removed === '1') return;
        const agent = card.dataset.agent;
        const roleSel = card.querySelector('.agent-role-select');
        const modelSel = card.querySelector('.agent-model-select');
        members.push({ agent, role: roleSel ? roleSel.value : 'developer', submodel: modelSel ? modelSel.value : state.config.ollamaModel, card });
    });
    return members;
}

function teamMemberName(labels, agent) {
    return typeof labels.__member === 'function' ? labels.__member(agent) : (labels[agent.agent] || agent.agent);
}

function buildRustAgentTeam(activeAgents, labels, lang) {
    const lead = activeAgents.find(agent => agent.role === 'lead') || activeAgents[0];
    const workers = activeAgents.filter(agent => agent !== lead);
    return [
        ...workers.map((agent, index) => ({
            role: {
                name: `worker_${index}_${agent.agent}`,
                label: `${teamMemberName(labels, agent)} · ${TRANSLATIONS[lang]['role-' + agent.role] || agent.role}`,
                instructions: `${ROLE_PROMPTS[agent.role]}\n${AGENT_COLLABORATION_PROMPT}\n${modelIdentity(agent.agent, agent.submodel, lang)}`,
                mutating: false
            },
            model: { provider: agent.agent, model: agent.submodel, reasoning: state.reasoningLevel },
            permissions: { mode: 'read-only' },
            depends_on: [], may_spawn: false
        })),
        {
            role: {
                name: 'lead',
                label: `${teamMemberName(labels, lead)} · ${TRANSLATIONS[lang]['role-' + lead.role] || lead.role}`,
                instructions: `${ROLE_PROMPTS[lead.role]}\n${AGENT_COLLABORATION_PROMPT}\n${modelIdentity(lead.agent, lead.submodel, lang)}\nSynthétise les contributions de tes dépendances et livre le résultat final.`,
                mutating: true
            },
            model: { provider: lead.agent, model: lead.submodel, reasoning: state.reasoningLevel },
            permissions: { mode: state.permissionMode },
            depends_on: workers.map((agent, index) => `worker_${index}_${agent.agent}`), may_spawn: true
        }
    ];
}

async function sendRustAgentTeam(task, taskDraft, activeAgents, labels) {
    if (state.config.rustAgentCore === false) return false;
    const lang = state.language || 'fr';
    const lead = activeAgents.find(agent => agent.role === 'lead') || activeAgents[0];
    const team = buildRustAgentTeam(activeAgents, labels, lang);
    const { aiText = '', names = [], images = [] } = taskDraft;
    if (!state.currentAgentConvId) state.currentAgentConvId = crypto.randomUUID();
    const response = await fetch('/api/rust-agent-team', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/x-ndjson' },
        signal: agentAbort?.signal,
        body: JSON.stringify({
            team, message: task + aiText, root: state.projectRoot,
            permissionMode: state.permissionMode, language: lang,
            reasoningLevel: state.reasoningLevel, images, stream: true,
            conversationId: state.currentAgentConvId,
            sessionId: state.agentConversations.find(conv => conv.id === state.currentAgentConvId)?.sessionId
        })
    });
    if (response.status === 404 || response.status === 503) return false;

    addMsg($('#agents-log'), 'user', lang === 'en' ? 'You' : 'Vous', task + (names.length ? `\n📎 ${names.join(', ')}` : ''));
    saveConversation('agents');
    const workers = activeAgents.filter(agent => agent !== lead);
    const timeline = window.ZaalisTimeline.create($('#agents-log'), {
        label: teamMemberName(labels, lead), checkpoint: () => saveConversation('agents')
    });
    const byId = new Map();
    let interrupted = false;
    const data = await readAgentEventStream(response, (event) => {
        handleRustInteractiveEvent(event).catch((err) => { console.error('[Swarm/Team interactive event]', err); });
        timeline.onEvent(event);
        window.ZaalisWorkspace?.onAgentEvent(event);
        if (event.type === 'rust_event' && event.event) {
            const frame = event.event;
            if (frame.type === 'agent_spawned' && frame.agent) {
                byId.set(frame.agent.id, frame.agent.role && frame.agent.role.name);
            }
            if (frame.type === 'agent_state_changed') {
                const currentState = frame.state?.state || frame.state;
                if (['failed', 'cancelled'].includes(currentState)) interrupted = true;
                const roleName = byId.get(frame.agent_id);
                const selected = roleName === 'lead' ? lead : workers.find((agent, index) => roleName === `worker_${index}_${agent.agent}`);
                const card = selected && selected.card;
                if (card) {
                    const badge = card.querySelector('.agent-badge');
                    const stateName = frame.state && frame.state.state || 'running';
                    card.classList.toggle('working', stateName === 'running');
                    if (badge) { badge.textContent = stateName; badge.className = `agent-badge ${stateName === 'done' ? 'done' : 'working'}`; }
                }
            }
        }
    }).catch(error => ({ error: error.name === 'AbortError' ? uiText('Interrompu.') : error.message }));
    if (data.error) timeline.fail(data.error);
    else timeline.finish(data);
    followScroll($('#agents-log'));
    saveConversation('agents', true);
    if (data.workspaceSelection) await applyWorkspaceSelection(data.workspaceSelection, state.agentConversations.find(conv => conv.id === state.currentAgentConvId));
    return { completed: !data.error && !interrupted };
}

// A read-only worker may be retried: a dropped connection, a rate limit or a
// provider overload should not silence a member of the team for the whole task.
async function callWorkerWithRetry(agent, submodel, message, images, signal, options, onRetry) {
    const transient = text => /(429|5\d\d|timeout|timed out|overload|rate.?limit|temporar|ECONN|ETIMEDOUT|fetch failed|connexion|surcharg)/i.test(String(text || ''));
    let last = { error: 'unknown' };
    for (let attempt = 0; attempt < 3; attempt++) {
        if (signal && signal.aborted) throw new DOMException('Stopped', 'AbortError');
        try {
            const data = await callAgentAI(agent, submodel, message, images, signal, [], options);
            if (!data.error || !transient(data.error)) return data;
            last = data;
        } catch (error) {
            if (error && error.name === 'AbortError') throw error;
            last = { error: error && error.message || String(error) };
        }
        if (attempt < 2) {
            if (onRetry) onRetry(attempt + 1);
            await new Promise(resolve => setTimeout(resolve, 1500 * (attempt + 1)));
        }
    }
    return last;
}

async function sendAgentTask(input) {
    const lang = state.language || 'fr';
    let task = (input && typeof input === 'object') ? String(input.message || '').trim() : String(input || '').trim();
    if (!state.agentMode) {
        addMsg($('#agents-log'), 'system', null, lang === 'en' ? "Activate Agent Mode first." : "Activez le Mode Agents d'abord.");
        return;
    }

    const labels = { codex: 'Codex', claude: 'Claude', gemini: 'Gemini', grok: 'Grok', mistral: 'Mistral', kimi: 'Kimi', local: 'Ollama', gguf: 'GGUF' };
    for (const provider of window.compatProviders || []) labels[`compat:${provider.id}`] = provider.label;
    // A member is its card: several members may share one provider (two
    // Claude with different models), so never look a card up by provider.
    const activeAgents = activeTeamMembers();
    labels.__member = member => {
        const base = labels[member.agent] || member.agent;
        if (activeAgents.filter(other => other.agent === member.agent).length < 2) return base;
        const model = typeof submodelLabelFor === 'function' ? submodelLabelFor(member.agent, member.submodel) : '';
        return `${base} (${model || member.submodel})`;
    };

    const missingModels = activeAgents.filter(a => !a.submodel);
    if (missingModels.length) {
        addMsg($('#agents-log'), 'system', null,
            lang === 'en'
                ? `${missingModels.map(a => labels[a.agent] || a.agent).join(', ')} has no installed model selected.`
                : `${missingModels.map(a => labels[a.agent] || a.agent).join(', ')} n'a aucun modele installe selectionne.`);
        return;
    }

    if (activeAgents.length < 2) {
        addMsg($('#agents-log'), 'system', null, TRANSLATIONS[lang]['min-agents-required'] || 'Minimum 2 agents requis.');
        return;
    }

    agentTaskRunning = true;
    agentAbort = new AbortController();
    let queueMayContinue = false;
    const sendButton = $('#agents-send-btn');
    sendButton.innerHTML = STOP_ICON; sendButton.classList.add('stop');
    sendButton.setAttribute('aria-label', 'Arrêter la tâche');
    $('#agents-log').setAttribute('aria-busy', 'true');
    try {

    const rustDraft = (input && typeof input === 'object') ? input : createAgentDraft(task);
    const rustRun = await sendRustAgentTeam(task, rustDraft, activeAgents, labels);
    if (rustRun) { queueMayContinue = rustRun.completed; return; }

    // Identify lead agent
    const leadIdx = activeAgents.findIndex(a => a.role === 'lead');
    let leadAgent;
    let workers = [];

    if (leadIdx !== -1) {
        leadAgent = activeAgents[leadIdx];
        workers = activeAgents.filter((_, idx) => idx !== leadIdx);
    } else {
        leadAgent = activeAgents[0];
        workers = activeAgents.slice(1);
        const noLeadMsg = lang === 'en'
            ? `No Project Lead selected. ${labels[leadAgent.agent]} will coordinate the response.`
            : `Aucun Chef de projet selectionne. ${labels[leadAgent.agent]} coordonnera la reponse.`;
        addMsg($('#agents-log'), 'system', null, noLeadMsg);
    }

    // Attach any selected files/images to the task given to the agents.
    const taskDraft = (input && typeof input === 'object') ? input : createAgentDraft(task);
    const { aiText = '', names = [], images: taskImages = [] } = taskDraft;
    const displayTask = task + (names.length ? `\n📎 ${names.join(', ')}` : '');
    task = task + aiText;
    // No static project tree here any more: every agent now runs on the engine,
    // which injects the project context itself and lets the agent read the real
    // files with glob/grep/read instead of working from a frozen listing.
    addMsg($('#agents-log'), 'user', lang === 'en' ? 'You' : 'Vous', displayTask);

    const agentsLog = $('#agents-log');

    // Thinking indicator = ONE standalone rectangle (no chat bubble around it),
    // with the wavy-dot animation. It shows only each agent's status
    // (analysing → done), never their full text — the lead does the summary.
    const teamBox = document.createElement('div');
    teamBox.className = 'msg msg-ai';
    teamBox.innerHTML = `
        <div class="team-thinking">
            <canvas class="wave-canvas"></canvas>
            <div class="team-thinking-body">
                <div class="team-thinking-head">
                    <span class="team-thinking-spark"></span>
                    <span>${TRANSLATIONS[lang]['team-thinking-title']}</span>
                    <span class="team-progress">0/${workers.length}</span>
                </div>
                <div class="team-thinking-list"></div>
            </div>
        </div>`;
    agentsLog.appendChild(teamBox);
    followScroll(agentsLog);
    const teamList = teamBox.querySelector('.team-thinking-list');
    const teamProgress = teamBox.querySelector('.team-progress');
    const waveCanvas = teamBox.querySelector('.wave-canvas');
    startWave(waveCanvas);

    let context = '';
    let completedCount = 0;

    // Run worker agents sequentially — each only contributes to the shared context.
    for (const member of workers) {
        const { agent, role, submodel, card } = member;
        if (agentAbort.signal.aborted) throw new DOMException('Stopped', 'AbortError');
        card.classList.add('working');
        const badge = card.querySelector('.agent-badge');
        badge.textContent = TRANSLATIONS[lang]['status-working'];
        badge.className = 'agent-badge working';

        const roleLabel = TRANSLATIONS[lang]['role-' + role] || role;
        const line = document.createElement('div');
        line.className = 'team-agent-line';
        line.innerHTML = `<span class="team-agent-name">${teamMemberName(labels, member)} · ${roleLabel}</span><span class="team-agent-status">${lang === 'en' ? 'analysing…' : 'analyse en cours…'}</span>`;
        teamList.appendChild(line);
        followScroll(agentsLog);
        const statusText = line.querySelector('.team-agent-status');

        // Same engine as Chat and the CLI: the role is layered on top of the
        // engine prompt, so a worker keeps read/glob/grep to inspect the real
        // project instead of guessing from a static tree.  read-only means it
        // can never write, which is what kept several agents safe until now.
        const workerRolePrompt = `${ROLE_PROMPTS[role]}\n${AGENT_COLLABORATION_PROMPT}\n${modelIdentity(agent, submodel, lang)}`;
        const fullMessage = context
            ? (lang === 'en'
                ? `[Previous agents context]:\n${context}\n\n[User task]: ${task}`
                : `[Contexte des agents precedents]:\n${context}\n\n[Tache utilisateur]: ${task}`)
            : task;

        try {
            // Workers are read-only, so a transient failure can safely be retried.
            const data = await callWorkerWithRetry(agent, submodel, fullMessage, taskImages, agentAbort.signal, {
                rolePrompt: workerRolePrompt,
                permissionMode: 'read-only',
                computerControl: false
            }, retry => { statusText.textContent = lang === 'en' ? `retrying (${retry})…` : `nouvel essai (${retry})…`; });
            if (data.error) {
                statusText.textContent = lang === 'en' ? 'error' : 'erreur';
                statusText.classList.add('err');
                // The lead must know a colleague is missing, not assume they had nothing to say.
                context += `\n[${teamMemberName(labels, member)} (${roleLabel})]: ${lang === 'en' ? 'UNAVAILABLE — this member failed' : 'INDISPONIBLE — ce membre a échoué'} (${String(data.error).slice(0, 200)}).\n`;
            } else {
                statusText.textContent = TRANSLATIONS[lang]['lead-thinking-done'];
                statusText.classList.add('ok');
                context += `\n[${teamMemberName(labels, member)} (${roleLabel})]: ${data.response}\n`;
            }
        } catch (err) {
            if (err && err.name === 'AbortError') throw err;
            statusText.textContent = lang === 'en' ? 'connection error' : 'erreur de connexion';
            statusText.classList.add('err');
            context += `\n[${teamMemberName(labels, member)} (${roleLabel})]: ${lang === 'en' ? 'UNAVAILABLE — connection error' : 'INDISPONIBLE — erreur de connexion'}.\n`;
        }

        card.classList.remove('working');
        badge.textContent = TRANSLATIONS[lang]['status-done'];
        badge.className = 'agent-badge done';

        completedCount++;
        teamProgress.textContent = `${completedCount}/${workers.length}`;
        followScroll(agentsLog);
    }

    // Workers done — stop the animation, keep their statuses for a collapsed recap.
    stopWave(waveCanvas);
    const recapHTML = teamList.innerHTML;
    teamBox.remove();

    if (agentAbort.signal.aborted) throw new DOMException('Stopped', 'AbortError');
    const leadCard = leadAgent.card;
    leadCard.classList.add('working');
    const leadBadge = leadCard.querySelector('.agent-badge');
    leadBadge.textContent = TRANSLATIONS[lang]['status-working'];
    leadBadge.className = 'agent-badge working';

    const leadIsLocal = leadAgent.agent === 'local' || leadAgent.agent === 'gguf';
    // The lead runs the full engine (same tools as Chat and the CLI), so its
    // role prompt must NOT carry the old 4-block text protocol: the engine
    // supplies its own tool protocol and applies the changes server-side.
    const leadRolePrompt = `${ROLE_PROMPTS[leadAgent.role]}\n${AGENT_COLLABORATION_PROMPT}\n${modelIdentity(leadAgent.agent, leadAgent.submodel, lang)}`;
    const leadMessage = lang === 'fr'
        ? `[Tache utilisateur]: ${task}

Voici les contributions et analyses des autres membres de l'equipe :
${context}

En tant que Chef de Projet, synthetise leur travail, prends les decisions finales et formule une reponse unique, structuree, coherente et complete pour l'utilisateur.`
        : `[User task]: ${task}

Here are the contributions and analyses from the other team members:
${context}

As the Project Lead, synthesize their work, make final decisions, and formulate a single, structured, coherent, and complete response for the user.`;

    // Lead writes as a NORMAL chat message (its own bubble), streamed word-by-word,
    // with a collapsed recap of the team's statuses above it.
    const leadBody = addMsg(agentsLog, 'ai', labels[leadAgent.agent], '', true);
    const recapChevron = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    leadBody.innerHTML = `
        <details class="reasoning team-recap">
            <summary><span class="reasoning-spark"></span><span class="reasoning-label">${TRANSLATIONS[lang]['team-thinking-title']}</span>${recapChevron}</summary>
            <div class="reasoning-body team-thinking-list">${recapHTML}</div>
        </details>
        <div class="stream-target"></div>`;
    const streamTarget = leadBody.querySelector('.stream-target');
    startThinking(streamTarget);

    try {
        const data = await callAgentAI(leadAgent.agent, leadAgent.submodel, leadMessage, taskImages, agentAbort.signal, [], {
            rolePrompt: leadRolePrompt
        });
        stopThinking(streamTarget);
        if (data.error) {
            streamTarget.textContent = data.error;
            streamTarget.classList.add('error');
        } else {
            queueMayContinue = true;
            const formatted = formatAIResponse(data.response);
            if (formatted.includes('generated-image')) {
                streamTarget.innerHTML = formatted;
            } else {
                await streamInto(streamTarget, data.response, formatted, null, agentsLog);
            }
            // The engine already applied every edit/write/run server-side, so the
            // response must NOT be parsed for edits here — that would
            // apply the same changes a second time.  Show what it did instead.
            if (Array.isArray(data.toolResults) && data.toolResults.length) {
                leadBody.insertAdjacentHTML('beforeend', agentToolResultsHTML(data.toolResults));
                followScroll(agentsLog);
            }
        }
    } catch (err) {
        stopThinking(streamTarget);
        streamTarget.textContent = TRANSLATIONS[lang]['err-conn-lead'] || uiText('Erreur de connexion.');
        streamTarget.classList.add('error');
    }

    leadCard.classList.remove('working');
    leadBadge.textContent = TRANSLATIONS[lang]['status-done'];
    leadBadge.className = 'agent-badge done';
    followScroll(agentsLog);

    // Save this agents session to the (separate) agents history.
    saveConversation('agents');
    } catch (error) {
        addMsg($('#agents-log'), 'system', null, error.name === 'AbortError' ? uiText('Tâche interrompue.') : error.message);
        saveConversation('agents');
    } finally {
        const wasAborted = agentAbort?.signal.aborted;
        agentAbort = null; agentTaskRunning = false;
        sendButton.innerHTML = SEND_ICON; sendButton.classList.remove('stop');
        sendButton.setAttribute('aria-label', 'Envoyer la tâche');
        $('#agents-log').setAttribute('aria-busy', 'false');
        $$('.agent-card.working').forEach(card => card.classList.remove('working'));
        if (queueMayContinue && !wasAborted && pendingAgentQueue.length) {
            const next = takePendingAgentDraft();
            if (next) setTimeout(() => sendAgentTask(next), 0);
        }
    }
}

function handleAgentsSubmit() {
    const input = $('#agents-input');
    const text = input.value.trim();
    if (!text) return;
    if (agentTaskRunning) {
        if (queuePendingAgent(text)) resetInput(input);
        return;
    }
    sendAgentTask(text);
    resetInput(input);
}
$('#agents-input').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleAgentsSubmit();
    }
});
$('#agents-send-btn').addEventListener('click', () => {
    if (agentTaskRunning) { agentAbort?.abort(); return; }
    handleAgentsSubmit();
});

