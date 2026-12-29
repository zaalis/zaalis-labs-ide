// ==========================================================
//  CHAT - SINGLE AI
// ==========================================================
async function callAI(model, submodel, message, systemPrompt, images = [], signal = undefined, history = []) {
    const { keys, ...safeConfig } = state.config;
    const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model, submodel, message, systemPrompt,
            root: state.projectRoot,
            terminalSessionId: terminalSessionId || undefined,
            config: safeConfig,
            language: state.language || 'fr',
            reasoningLevel: state.reasoningLevel,
            images, history
        }),
        signal
    });
    try {
        return await res.json();
    } catch {
        return { error: `Reponse invalide du serveur (HTTP ${res.status} ${res.statusText})` };
    }
}

async function readAgentEventStream(res, onEvent) {
    const reader = res.body && res.body.getReader ? res.body.getReader() : null;
    if (!reader) {
        try { return await res.json(); }
        catch { return { error: `Reponse invalide du serveur (HTTP ${res.status} ${res.statusText})` }; }
    }
    const decoder = new TextDecoder();
    let buffer = '';
    let result = null;
    let streamError = null;
    let parseError = false;
    let session = '';
    const handleLine = (line) => {
        const clean = line.trim();
        if (!clean) return;
        let event = null;
        try {
            event = JSON.parse(clean);
        } catch {
            parseError = true;
            return;
        }
        // Two answers can stream at once (Chat and Agents): each event names its run.
        if (event.type === 'run_started') session = event.sessionId || event.runId || '';
        else if (session && !event.sessionId) event.sessionId = session;
        if (event.type === 'done') {
            result = event.result || {};
        } else if (event.type === 'error') {
            streamError = event.error || uiText('Erreur agent.');
        } else if (!event.type && event.error) {
            // A plain refusal (HTTP 4xx) is not a stream: show its own words.
            streamError = String(event.error);
        }
        if (typeof onEvent === 'function') onEvent(event);
    };
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            for (const line of lines) handleLine(line);
        }
        buffer += decoder.decode();
        if (buffer) handleLine(buffer);
    } finally {
        // Stopped or cut off: no closing event will ever come for its agents.
        window.ZaalisWorkspace?.endRun(session);
    }
    if (result) return result;
    if (streamError) return { error: streamError };
    if (parseError) return { error: `Flux agent invalide (HTTP ${res.status} ${res.statusText}).` };
    return { error: `Reponse agent incomplete (HTTP ${res.status} ${res.statusText}).` };
}

async function callAgentAI(model, submodel, message, images = [], signal = undefined, history = [], options = {}) {
    const { keys, ...safeConfig } = state.config;
    const wantsStream = typeof options.onEvent === 'function';
    const res = await fetch('/api/agent-chat', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(wantsStream ? { 'Accept': 'application/x-ndjson' } : {})
        },
        body: JSON.stringify({
            model,
            submodel,
            message,
            root: state.projectRoot,
            // Agents mode overrides these per agent: workers run read-only so
            // several of them can never fight over the same files.
            permissionMode: options.permissionMode || state.permissionMode,
            rolePrompt: options.rolePrompt || undefined,
            addDirs: Array.isArray(state.extraDirs) && state.extraDirs.length ? state.extraDirs : undefined,
            language: state.language || 'fr',
            config: safeConfig,
            reasoningLevel: state.reasoningLevel,
            images,
            history,
            conversationId: options.conversationId,
            sessionId: options.sessionId,
            computerControl: options.computerControl === undefined ? !!state.computerControl : !!options.computerControl,
            stream: wantsStream
        }),
        signal
    });
    if (wantsStream) return readAgentEventStream(res, (event) => {
        handleRustInteractiveEvent(event).catch((error) => {
            if (typeof showToast === 'function') showToast('Rust core', error.message || String(error), { icon: '!' });
        });
        options.onEvent(event);
    });
    try {
        return await res.json();
    } catch {
        return { error: `Reponse invalide du serveur (HTTP ${res.status} ${res.statusText})` };
    }
}

async function handleRustInteractiveEvent(event) {
    if (!event || !event.sessionId || !event.requestId) return;
    const lang = state.language || 'fr';
    let body = null;
    if (event.type === 'permission_required') {
        const detail = [event.target, ...(event.risks || [])].filter(Boolean).join('\n');
        const allow = await requestApproval(event.summary || (lang === 'en' ? 'Allow this action?' : 'Autoriser cette action ?'), detail, {
            host: event.approvalHost,
            sessionKey: event.sessionGrant ? JSON.stringify([event.sessionId, event.summary, event.target]) : ''
        });
        body = { kind: 'permission', allow: !!allow, scope: allow === 'session' ? 'session' : 'once' };
    } else if (event.type === 'plan_required') {
        const decision = await requestApproval(lang === 'en' ? 'Approve this implementation plan?' : "Approuver ce plan d'implémentation ?", event.content || '', { plan: true, host: event.approvalHost });
        body = { kind: 'plan', ...decision };
    } else if (event.type === 'clarification_required') {
        const answers = await window.ZaalisClarification.request(event.questions || []);
        body = { kind: 'clarification', answers };
    } else if (event.type === 'budget_required') {
        const allow = await requestApproval(lang === 'en' ? 'The agent budget is exhausted. Continue?' : "Le budget de l'agent est atteint. Continuer ?", event.limit || '', { host: event.approvalHost });
        body = { kind: 'budget', stop: !allow };
    }
    if (!body) return;
    const response = await fetch('/api/rust-core/decision', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, sessionId: event.sessionId, requestId: event.requestId })
    });
    if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || `Decision Rust HTTP ${response.status}`);
    }
}

// Token / context meter. It only ever shows what the provider reported for
// the most recent model call of this conversation; nothing is estimated.
function resetContextMeasure() {
    state.contextTokens = 0;
    state.contextMeasured = false;
}
function recordContextMeasure(tokens) {
    const value = Number(tokens);
    if (!Number.isFinite(value) || value <= 0) return;
    state.contextTokens = Math.round(value);
    state.contextMeasured = true;
    updateTokenMeter();
}
function updateTokenMeter() {
    const fill = $('#token-fill'), txt = $('#token-text');
    if (!fill || !txt) return;
    const win = contextWindow(modelSelect.value, submodelSelect.value);
    const measured = !!state.contextMeasured;
    const used = measured ? state.contextTokens || 0 : 0;
    const pct = measured ? Math.min(100, Math.round((used / win) * 100)) : 0;
    fill.style.width = pct + '%';
    fill.classList.toggle('warn', pct >= 70 && pct < 90);
    fill.classList.toggle('full', pct >= 90);
    txt.textContent = measured ? `${fmtTokens(used)} / ${fmtTokens(win)} (${pct}%)` : `— / ${fmtTokens(win)}`;
    const meter = $('#token-meter');
    if (meter) meter.dataset.measured = String(measured);
}

// Auto-compact the context when it nears the model's window (summarize old turns).
// Local models compact earlier (60 %) because they have smaller windows.
async function maybeCompact(model, submodel) {
    return compactContext(model, submodel, { force: false });
}

// Summarize older turns into a compact recap to free up context space.
// force = true runs it on demand (the /compact command), even below the threshold.
async function compactContext(model, submodel, opts = {}) {
    const force = !!opts.force;
    const conversation = opts.team
        ? state.agentConversations.find(conv => conv.id === state.currentAgentConvId)
        : state.conversations.find(conv => conv.id === state.currentConvId);
    const sessionId = conversation?.sessionId;
    const output = opts.team ? '#agents-log' : '#chat-messages';
    if (opts.team && !sessionId) {
        addMsg($(output), 'system', null, state.language === 'en' ? 'No active team session.' : 'Aucune session d’équipe active.');
        return false;
    }
    if (sessionId) {
        if (!force) return false; // The Rust loop owns automatic compaction, including tool rounds.
        const en = state.language === 'en';
        try {
            const response = await fetch('/api/rust-core/compact', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId })
            });
            const data = await response.json();
            if (!response.ok || data.error) throw new Error(data.error || 'Compactage impossible');
            if (data.changed && !opts.team) resetContextMeasure();
            addMsg($(output), 'system', null, data.changed
                ? (en ? 'Estimated history size' : 'Taille estimée de l’historique') + ` · ${data.before} → ${data.after} tokens`
                : (en ? 'Nothing to compact.' : 'Aucun gain de compactage possible.'));
            return !!data.changed;
        } catch (error) {
            addMsg($(output), 'system', null, error.message);
            return false;
        }
    }
    const win = contextWindow(model, submodel);
    const threshold = (model === 'local' || model === 'gguf') ? 0.60 : 0.75;
    const lang = state.language || 'fr';
    // Automatic compaction relies on the provider's exact measurement only.
    if (!force && (!state.contextMeasured || state.contextTokens < win * threshold)) return false;
    if (state.chatHistory.length <= 4) {
        if (force) addMsg($('#chat-messages'), 'system', null,
            lang === 'en' ? 'Nothing to compact yet — the conversation is too short.'
                          : 'Rien à compacter pour l’instant — la conversation est trop courte.');
        return false;
    }
    const keep = 4;
    const older = state.chatHistory.slice(0, state.chatHistory.length - keep);
    const recent = state.chatHistory.slice(state.chatHistory.length - keep);
    const text = older.map(h => `${h.role}: ${h.content}`).join('\n');
    addMsg($('#chat-messages'), 'system', null, lang === 'en' ? 'Compacting context…' : 'Compactage du contexte…');
    try {
        const prompt = (lang === 'en'
            ? 'Summarize the conversation below concisely, keeping every important fact, decision, file and context. Under 250 words:\n\n'
            : 'Resume la conversation ci-dessous de maniere concise, en gardant chaque fait, decision, fichier et contexte important. En moins de 250 mots :\n\n') + text;
        const data = await callAI(model, submodel, prompt, null, [], undefined, []);
        const summary = String((data && data.response) || '').trim();
        // Without a summary the older messages would simply be lost.
        if (!summary || data.error) throw new Error('compaction');
        state.chatHistory = [{ role: 'user', content: (lang === 'en' ? '[Earlier context summary]: ' : '[Résumé du contexte précédent] : ') + summary }, ...recent];
        // The new size is unknown until the provider measures the next call.
        resetContextMeasure();
        updateTokenMeter();
        addMsg($('#chat-messages'), 'system', null,
            lang === 'en' ? 'Context compacted. Its exact size will be measured on the next reply.' : 'Contexte compacté. Sa taille exacte sera mesurée à la prochaine réponse.');
        saveConversation();
        return true;
    } catch {
        addMsg($('#chat-messages'), 'system', null,
            lang === 'en' ? 'Compaction failed.' : 'Échec du compactage.');
        return false;
    }
}

// --- Send / Stop button state ---
let chatAbort = null;
const pendingChatQueue = new window.ZaalisPendingQueue('chat-input');
const pendingAgentQueue = new window.ZaalisPendingQueue('agents-input');
pendingChatQueue.onSend = () => { if (!chatAbort && pendingChatQueue.length) sendChat(pendingChatQueue.take()); };
pendingAgentQueue.onSend = () => { if (!agentTaskRunning && pendingAgentQueue.length) sendAgentTask(pendingAgentQueue.take()); };
let agentTaskRunning = false;
let agentAbort = null;
const SEND_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';
const STOP_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="none"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>';
function createQueuedDraft(message) {
    const consumed = consumeAttachments();
    return { message: String(message || '').trim(), ...consumed };
}
function createChatDraft(message) { return createQueuedDraft(message); }
function createAgentDraft(message) { return createQueuedDraft(message); }
function queuePendingChat(message) { pendingChatQueue.push(createChatDraft(message), state.currentConvId); return true; }
function queuePendingAgent(message) { pendingAgentQueue.push(createAgentDraft(message), state.currentAgentConvId); return true; }
function takePendingChatDraft() { return pendingChatQueue.take(); }
function takePendingAgentDraft() { return pendingAgentQueue.take(); }
function setChatBusy(on) {
    const btn = $('#send-btn');
    document.body.classList.toggle('ai-busy', !!on);
    if (typeof renderProjectPanelHistory === 'function') renderProjectPanelHistory(activeKind());
    else if (typeof renderSidebarConversations === 'function') renderSidebarConversations();
    if (!btn) return;
    btn.setAttribute('aria-label', on ? 'Arrêter la réponse' : 'Envoyer le message');
    btn.setAttribute('title', on ? 'Arrêter la réponse' : 'Envoyer le message');
    $('#chat-messages')?.setAttribute('aria-busy', String(!!on));
    btn.classList.toggle('stop', on);
    btn.innerHTML = on ? STOP_ICON : SEND_ICON;
}

// Whatever breaks while a message is prepared, the composer is given back:
// otherwise every later message would only join a queue that never moves.
async function sendChat(input) {
    try { return await runChatTurn(input); }
    catch (error) {
        chatAbort = null;
        setChatBusy(false);
        window.ZaalisReportError?.('chat_turn', error);
        showToast(state.language === 'en' ? 'Message not sent' : 'Message non envoyé', String(error?.message || error), { icon: '!' });
    }
}
async function runChatTurn(input) {
    const model = modelSelect.value;
    // The model list of a subscription may still be loading: use the saved choice.
    const submodel = submodelSelect.value || (model === state.config.aiModel ? state.config.aiSubmodel : '') || '';
    if (model === 'gguf' && !submodel) {
        showToast(state.language === 'en' ? 'No GGUF model' : 'Aucun modèle GGUF',
            state.language === 'en' ? 'Install a local model before starting this chat.' : 'Installez un modèle local avant de démarrer ce chat.', { icon: '!' });
        $('#gguf-install-shortcut')?.focus();
        return;
    }

    const lang = state.language || 'fr';
    const draft = (input && typeof input === 'object') ? input : createChatDraft(input);
    const message = draft.message || '';
    const { aiText = '', names = [], images = [] } = draft;

    const isLocal = model === 'local' || model === 'gguf';
    const modelLabel = providerShortLabel(modelSelect.options[modelSelect.selectedIndex]);
    let completed = false;
    let aborted = false;

    // Claim the turn before the first await: rapid submits must join the queue.
    const controller = new AbortController();
    chatAbort = controller;
    setChatBusy(true);
    await maybeCompact(model, submodel);
    if (controller.signal.aborted) { chatAbort = null; setChatBusy(false); return; }

    // Project tree goes into the SYSTEM prompt (background), on the first message
    // OR whenever the project changed since the last injection — so switching
    // project "à chaud" actually updates the assistant's context instead of
    // keeping the old tree. Weak models still don't get it on every turn.
    // Project context is injected by /api/agent-chat, shared with the CLI.
    if (state.projectRoot) state.lastContextRoot = state.projectRoot;
    let aiMessage = message + aiText;
    // /fast and /deep tweak the answer style without touching the tool protocol.
    if (state.responseStyle === 'fast') {
        aiMessage += lang === 'en'
            ? '\n\n[STYLE] Be concise: short, direct answers, minimal preamble.'
            : '\n\n[STYLE] Sois concis : réponses courtes et directes, peu de préambule.';
    } else if (state.responseStyle === 'deep') {
        aiMessage += lang === 'en'
            ? '\n\n[STYLE] Be thorough: consider edge cases, explain trade-offs, and verify with reads/searches when useful.'
            : '\n\n[STYLE] Sois approfondi : considère les cas limites, explique les compromis, et vérifie via lectures/recherches si utile.';
    }
    // user message stays clean
    const displayMsg = message + (names.length ? `\n📎 ${names.join(', ')}` : '');
    addMsg($('#chat-messages'), 'user', lang === 'en' ? 'You' : 'Vous', displayMsg);
    saveConversation('chat');
    const activeConversation = state.conversations.find(conv => conv.id === state.currentConvId);
    // One message holds the whole turn, in order: text, actions, file changes.
    const timeline = window.ZaalisTimeline.create($('#chat-messages'), {
        label: modelLabel, checkpoint: () => saveConversation('chat')
    });
    const body = timeline.body;
    if (isMaxReasoning()) body.classList.add('max-reasoning-text');

    // For local models, limit history to avoid overflowing the context window.
    // Keep only the last N turns so the system prompt + project context fit.
    let history = state.chatHistory.slice();
    if (isLocal) {
        const win = contextWindow(model, submodel);
        const sysTokens = 4096;
        const msgTokens = estimateTokens(aiMessage);
        const budget = Math.max(0, win - sysTokens - msgTokens - 2048); // reserve 2k for response
        let histTokens = 0;
        let cutIdx = history.length;
        for (let i = history.length - 1; i >= 0; i--) {
            histTokens += estimateTokens(history[i].content);
            if (histTokens > budget) { cutIdx = i + 1; break; }
        }
        if (cutIdx > 0 && cutIdx < history.length) {
            history = history.slice(cutIdx);
        }
    }

    try {
        const data = await callAgentAI(model, submodel, aiMessage, images, controller.signal, history, {
            conversationId: activeConversation?.id,
            sessionId: activeConversation?.sessionId,
            onEvent: (event) => {
                if (event && event.type === 'context_measured') recordContextMeasure(event.tokens);
                timeline.onEvent(event);
                window.ZaalisWorkspace?.onAgentEvent(event);
            }
        });
        if (data.usage) {
            recordContextMeasure(data.usage.context);
            state.lastTurnUsage = { input: data.usage.turnInput || 0, output: data.usage.turnOutput || 0, model: `${model} / ${submodel}` };
        }
        if (data.workspaceSelection) await applyWorkspaceSelection(data.workspaceSelection, activeConversation);
        if (data.error) {
            timeline.fail(data.error);
        } else {
            completed = true;
            const responseText = data.response || '';
            const formatted = formatAIResponse(responseText);
            const isImg = formatted.includes('generated-image');
            // A generated image is a single picture, not a working timeline.
            body.classList.toggle('has-image', isImg);
            if (isImg) {
                timeline.finish(data);
                body.innerHTML = formatted;
                body.dataset.markdownSource = responseText;
            } else {
                timeline.finish(data);
            }

            // Update conversation memory + token meter. For images, keep a light
            // placeholder in memory instead of the heavy base64 data URL.
            let assistantMemory = responseText;
            if (isImg) {
                const am = responseText.match(/!\[([^\]]*)\]/);
                assistantMemory = am && am[1] ? `[Image générée : ${am[1]}]` : '[Image générée]';
            }
            if (Array.isArray(data.toolResults) && data.toolResults.length) {
                const toolMemory = data.toolResults
                    .map(t => `[${t.tool || 'outil'}] ${t.summary || ''}\n${String(t.text || '').slice(0, 4000)}`)
                    .join('\n\n');
                assistantMemory += `\n\n[Outils utilises]\n${toolMemory}`;
            }
            if (Array.isArray(data.todos) && data.todos.length) {
                const todoMemory = data.todos
                    .map(t => `- [${t.status || 'pending'}] ${t.content || ''}`)
                    .join('\n');
                assistantMemory += `\n\n[TODO STATE]\n${todoMemory}`;
            }
            state.chatHistory.push({ role: 'user', content: aiMessage }, { role: 'assistant', content: assistantMemory });
        }
    } catch (err) {
        if (err && err.name === 'AbortError') {
            aborted = true;
            timeline.fail(lang === 'en' ? 'Stopped.' : 'Interrompu.');
            pendingChatQueue.render();
        } else {
            timeline.fail(TRANSLATIONS[lang]['err-conn'] || uiText('Erreur de connexion au serveur.'));
        }
    } finally {
        chatAbort = null;
        setChatBusy(false);
    }

    if (!completed) {
        const retry = document.createElement('button'); retry.type = 'button';
        retry.className = 'collab-retry'; retry.textContent = lang === 'en' ? 'Retry this request' : 'Réessayer cette demande';
        retry.addEventListener('click', () => { if (!chatAbort) { retry.remove(); sendChat(draft); } });
        body.append(retry);
    }
    saveConversation('chat', true);
    const measuredConversation = state.conversations.find(conv => conv.id === state.currentConvId);
    if (measuredConversation && state.contextMeasured && measuredConversation.contextTokens !== state.contextTokens) {
        measuredConversation.contextTokens = state.contextTokens;
        persistChats('chat');
    }
    if (completed && !aborted && pendingChatQueue.length) {
        const next = takePendingChatDraft();
        if (next) setTimeout(() => sendChat(next), 0);
    }
}

// Handle AI file modifications based on permission mode.
// Writes EVERY file block the model emits (creating files/folders as needed),
// not just the currently-open file — this is what makes it behave like a CLI/IDE.
// ==========================================================
//  DIFF-BASED FILE EDITS (Claude-Code-style Edit tool)
// ==========================================================
// Curly quotes -> straight, so a SEARCH typed with straight quotes still matches
// a file that uses typographic quotes (mirrors Claude Code's normalizeQuotes).
function normalizeQuotesEdit(s) {
    return String(s)
        .replace(/[‘’]/g, "'")
        .replace(/[“”]/g, '"');
}
// Strip trailing whitespace per line (Claude Code does this on new_string,
// except for markdown where two trailing spaces are a hard line break).
function stripTrailingWS(s) {
    return String(s).split('\n').map(l => l.replace(/[ \t]+$/, '')).join('\n');
}
function countOccurrences(hay, needle) {
    if (!needle) return 0;
    let n = 0, i = 0;
    while ((i = hay.indexOf(needle, i)) !== -1) { n++; i += needle.length; }
    return n;
}

// Apply one SEARCH/REPLACE hunk to `content`. Returns { ok, content, error }.
// Robustness ladder: exact match -> trailing-whitespace-insensitive -> quote
// normalized. Enforces uniqueness like Claude Code (ambiguous = error).
function applyOneHunk(content, search, replace, isMarkdown) {
    const newText = isMarkdown ? replace : stripTrailingWS(replace);

    // Insertion into empty file / append when SEARCH is empty.
    if (search === '') {
        return { ok: true, content: content ? content + '\n' + newText : newText };
    }

    // 1) exact
    let count = countOccurrences(content, search);
    if (count === 1) return { ok: true, content: content.replace(search, () => newText) };
    if (count > 1) return { ok: false, error: `le texte SEARCH apparaît ${count} fois (ajoute des lignes de contexte pour le rendre unique)` };

    // 2) trailing-whitespace-insensitive match (line by line)
    const looseSearch = stripTrailingWS(search);
    const looseContent = stripTrailingWS(content);
    count = countOccurrences(looseContent, looseSearch);
    if (count === 1) {
        // Find the matching span in the ORIGINAL content by walking lines.
        const idx = looseContent.indexOf(looseSearch);
        const before = looseContent.slice(0, idx);
        const startLine = before.split('\n').length - 1;
        const origLines = content.split('\n');
        const searchLineCount = looseSearch.split('\n').length;
        const actual = origLines.slice(startLine, startLine + searchLineCount).join('\n');
        if (countOccurrences(content, actual) === 1) {
            return { ok: true, content: content.replace(actual, () => newText) };
        }
    }

    // 3) quote-normalized match
    const nContent = normalizeQuotesEdit(content);
    const nSearch = normalizeQuotesEdit(search);
    count = countOccurrences(nContent, nSearch);
    if (count === 1) {
        const idx = nContent.indexOf(nSearch);
        const actual = content.substr(idx, search.length);
        if (countOccurrences(content, actual) === 1) {
            return { ok: true, content: content.replace(actual, () => newText) };
        }
    }
    if (count > 1) return { ok: false, error: `le texte SEARCH apparaît ${count} fois (rends-le unique)` };

    return { ok: false, error: uiText('le texte SEARCH est introuvable dans le fichier (copie-le EXACTEMENT, indentation comprise)') };
}

// Build a compact red/green diff (HTML) from a list of applied hunks.
function diffCardHTML(path, hunks) {
    const rows = [];
    for (const h of hunks) {
        (h.search ? h.search.split('\n') : []).forEach(l => rows.push(`<div class="diff-line del">- ${escapeHTML(l)}</div>`));
        (h.replace ? h.replace.split('\n') : []).forEach(l => rows.push(`<div class="diff-line add">+ ${escapeHTML(l)}</div>`));
        rows.push('<div class="diff-sep"></div>');
    }
    if (rows.length && rows[rows.length - 1] === '<div class="diff-sep"></div>') rows.pop();
    const icon = '<svg class="file-card-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
    const chevron = '<svg class="file-card-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    return `<details class="file-card diff-card"><summary>${icon}<span class="file-card-name">${escapeHTML(path)}</span><span class="diff-badge">diff</span>${chevron}</summary><div class="file-card-body diff-body">${rows.join('')}</div></details>`;
}

function commandCardHTML(cmd, output, opts = {}) {
    const lang = opts.lang || state.language || 'fr';
    const failed = !!opts.error;
    const duration = opts.duration != null ? ` · ${opts.duration}s` : '';
    const badge = failed ? (lang === 'en' ? 'error' : 'erreur') : `ok${duration}`;
    const title = lang === 'en' ? 'Command' : 'Commande';
    const empty = lang === 'en' ? '(no output)' : '(aucune sortie)';
    const text = `$ ${cmd}\n\n${failed ? opts.error : ((output || '').trim() || empty)}`;
    const icon = '<svg class="file-card-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>';
    const chevron = '<svg class="file-card-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    return `<details class="file-card tool-card command-card"><summary>${icon}<span class="file-card-name">${escapeHTML(title)}</span><span class="tool-badge">${escapeHTML(badge)}</span>${chevron}</summary><div class="file-card-body tool-card-body"><pre class="tool-pre">${escapeHTML(text)}</pre></div></details>`;
}

function agentToolCardHTML(result) {
    const lang = state.language || 'fr';
    const failed = !!(result && (result.error || result.blocked));
    const title = (result && (result.summary || result.tool)) || (lang === 'en' ? 'Tool' : 'Outil');
    const badge = failed ? (lang === 'en' ? 'blocked' : 'bloque') : 'ok';
    const text = (result && result.text) ? String(result.text) : (lang === 'en' ? '(no output)' : '(aucun resultat)');
    const icon = '<svg class="file-card-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82V9a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82z"/></svg>';
    const chevron = '<svg class="file-card-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    return `<details class="file-card tool-card command-card"><summary>${icon}<span class="file-card-name">${escapeHTML(title)}</span><span class="tool-badge">${escapeHTML(badge)}</span>${chevron}</summary><div class="file-card-body tool-card-body"><pre class="tool-pre">${escapeHTML(text)}</pre></div></details>`;
}

function pluralFr(n, one, many) { return n === 1 ? one : many; }
function toolDisplayName(result) {
    const tool = String(result && result.tool || '').toLowerCase();
    const input = result && result.input || {};
    if (tool === 'glob') return `glob ${input.pattern || ''}`.trim();
    if (tool === 'grep') return `grep ${input.pattern || ''}`.trim();
    if (tool === 'read') return `read ${(input.paths || []).join(', ')}`.trim();
    if (tool === 'task') return `sous-agent ${input.title || ''}`.trim();
    if (tool === 'todo') return 'todo';
    if (tool === 'run') return `run ${input.command || ''}`.trim();
    return result.summary || tool || 'outil';
}
function toolRunDetailsHTML(results) {
    if (!results.length) return '';
    const lang = state.language || 'fr';
    const count = results.length;
    const label = lang === 'en'
        ? `${count} ${count === 1 ? 'command executed' : 'commands executed'}`
        : `${count} ${pluralFr(count, 'commande executee', 'commandes executees')}`;
    const chevron = '<svg class="file-card-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    const body = results.map(r => {
        const failed = !!(r.error || r.blocked);
        const name = toolDisplayName(r);
        const badge = failed ? (lang === 'en' ? 'error' : 'erreur') : (r.tool || 'outil');
        const text = r.text ? String(r.text) : (lang === 'en' ? '(no output)' : '(aucun resultat)');
        return `<details class="ghost-tool-item${failed ? ' is-error' : ''}">
            <summary><span class="ghost-tool-name">${escapeHTML(name)}</span><span class="ghost-tool-badge">${escapeHTML(badge)}</span>${chevron}</summary>
            <pre class="ghost-tool-pre">${escapeHTML(text)}</pre>
        </details>`;
    }).join('');
    return `<details class="ghost-tool-group">
        <summary><span class="ghost-chevron">${chevron}</span><span>${escapeHTML(label)}</span></summary>
        <div class="ghost-tool-body">${body}</div>
    </details>`;
}
function fileChangeDetailsHTML(results) {
    const changes = [];
    for (const r of results) {
        const tool = String(r.tool || '').toLowerCase();
        const input = r.input || {};
        if (tool === 'edit' && input.path) {
            changes.push({
                kind: state.language === 'en' ? 'Modified' : 'Modifie',
                path: input.path,
                body: diffCardHTML(input.path, input.hunks || [])
            });
        } else if (tool === 'write' && input.path) {
            const content = String(input.content || '');
            changes.push({
                kind: state.language === 'en' ? 'Written' : 'Ecrit',
                path: input.path,
                body: `<pre class="ghost-tool-pre">${escapeHTML(content || '(vide)')}</pre>`
            });
        }
    }
    if (!changes.length) return '';
    const lang = state.language || 'fr';
    const label = lang === 'en'
        ? `${changes.length} ${changes.length === 1 ? 'file changed' : 'files changed'}`
        : `${changes.length === 1 ? 'Un fichier modifie' : changes.length + ' fichiers modifies'}`;
    const chevron = '<svg class="file-card-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    const body = changes.map(c => `<details class="ghost-tool-item ghost-file-change">
        <summary><span class="ghost-tool-name">${escapeHTML(c.kind)} ${escapeHTML(c.path)}</span>${chevron}</summary>
        <div class="ghost-tool-nested">${c.body}</div>
    </details>`).join('');
    return `<details class="ghost-tool-group ghost-change-group">
        <summary><span class="ghost-chevron">${chevron}</span><span>${escapeHTML(label)}</span></summary>
        <div class="ghost-tool-body">${body}</div>
    </details>`;
}
function agentToolResultsHTML(results) {
    const list = Array.isArray(results) ? results : [];
    const changes = list.filter(r => ['edit', 'write'].includes(String(r.tool || '').toLowerCase()));
    const reads = list.filter(r => !['edit', 'write'].includes(String(r.tool || '').toLowerCase()));
    return fileChangeDetailsHTML(changes) + toolRunDetailsHTML(reads);
}

// Auto-grow a textarea downward as the user types (up to its CSS max-height).
function autoGrow(el) {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 120) + 'px';
}
function resetInput(el) { if (el) { el.value = ''; el.style.height = 'auto'; } }
['#chat-input', '#agents-input'].forEach(sel => {
    const t = $(sel);
    if (t) t.addEventListener('input', () => autoGrow(t));
});

// ---- Slash commands — central registry + handlers live in commands.js
// (SLASH_COMMANDS and runSlashCommand are defined there). This block only owns
// the Anthropic-style suggestion menu / input wiring.
const slashInput = $('#chat-input');
const slashMenu = document.createElement('div');
slashMenu.className = 'slash-menu';
slashMenu.id = 'slash-menu';
slashInput.closest('.chat-input-area').appendChild(slashMenu);
let slashItems = [], slashIndex = 0;
const slashOpen = () => slashMenu.classList.contains('open');

function renderSlash() {
    const lang = state.language || 'fr';
    slashMenu.innerHTML = '';
    slashItems.forEach((c, i) => {
        const item = document.createElement('div');
        item.className = 'slash-item' + (i === slashIndex ? ' active' : '');
        item.innerHTML = `<span class="slash-name">/${c.name}</span><span class="slash-desc">${lang === 'en' ? c.en : c.fr}</span>`;
        item.addEventListener('mousedown', e => { e.preventDefault(); slashIndex = i; acceptSlash(); });
        slashMenu.appendChild(item);
    });
}
function openSlash(prefix) {
    slashItems = SLASH_COMMANDS.filter(c => c.name.startsWith(prefix));
    if (!slashItems.length) { closeSlash(); return; }
    slashIndex = 0;
    renderSlash();
    slashMenu.classList.add('open');
    slashMenu.scrollTop = 0;
}
function closeSlash() { slashMenu.classList.remove('open'); slashItems = []; }
function moveSlash(d) {
    slashIndex = (slashIndex + d + slashItems.length) % slashItems.length;
    renderSlash();
    // Enter runs the highlighted command: it must never be out of sight.
    slashMenu.children[slashIndex]?.scrollIntoView({ block: 'nearest' });
}
function acceptSlash() {
    const cmd = slashItems[slashIndex];
    closeSlash();
    if (!cmd) { resetInput(slashInput); return; }
    // Commands that take arguments: prefill "/name " and keep editing instead of
    // running immediately, so the user can type the pattern/path/etc.
    if (cmd.args) {
        slashInput.value = '/' + cmd.name + ' ';
        autoGrow(slashInput);
        slashInput.focus();
        return;
    }
    resetInput(slashInput);
    runSlashCommand(cmd.name, '');
}

// Decide whether a typed line is a command or a normal message.
function handleChatSubmit() {
    let text = slashInput.value.trim();
    if (!text) return;
    closeSlash();
    // Raccourcis façon Claude Code : `!commande` = /run, `# note` = /remember.
    // Ils agissent sur le projet : sans projet, ou sur plusieurs lignes (un texte
    // collé qui commence par un titre Markdown), c'est un message ordinaire.
    if (state.projectRoot && !text.includes('\n')) {
        if (text.startsWith('!') && text.length > 1) text = '/run ' + text.slice(1).trim();
        else if (/^#\s+\S/.test(text)) text = '/remember ' + text.replace(/^#\s+/, '');
    }
    if (text.startsWith('/')) {
        if (chatAbort) {
            const lang = state.language || 'fr';
            showToast(lang === 'en' ? 'Command paused' : 'Commande en pause',
                lang === 'en' ? 'Wait for the current answer before running a slash command.' : 'Attends la fin de la reponse en cours pour lancer une commande slash.',
                { icon: '!', duration: 2400 });
            return;
        }
        const parts = text.slice(1).split(/\s+/);
        const name = parts[0].toLowerCase();
        const argStr = text.slice(1 + parts[0].length).trim();
        resetInput(slashInput);
        runSlashCommand(name, argStr);
        return;
    }
    if (chatAbort) {
        if (queuePendingChat(text)) resetInput(slashInput);
        return;
    }
    sendChat(createChatDraft(text));
    resetInput(slashInput);
}

// Show/hide the menu as the user types a "/command" (no space yet).
slashInput.addEventListener('input', () => {
    const v = slashInput.value;
    if (/^\/[\w.:-]*$/.test(v)) openSlash(v.slice(1).toLowerCase());
    else closeSlash();
});
// Capture phase so menu navigation wins over the Enter-to-send handler below.
slashInput.addEventListener('keydown', e => {
    if (!slashOpen()) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); e.stopImmediatePropagation(); moveSlash(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); e.stopImmediatePropagation(); moveSlash(-1); }
    else if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) { e.preventDefault(); e.stopImmediatePropagation(); acceptSlash(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeSlash(); }
}, true);
document.addEventListener('click', e => { if (!slashMenu.contains(e.target) && e.target !== slashInput) closeSlash(); });

// Chat input — Enter sends, Shift+Enter inserts a new line.
$('#chat-input').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleChatSubmit();
    }
});
$('#send-btn').addEventListener('click', () => {
    // While the AI is generating, the button is a "stop" circle -> cancel.
    if (chatAbort) { chatAbort.abort(); return; }
    handleChatSubmit();
});

