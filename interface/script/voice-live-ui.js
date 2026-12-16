/* Live voice (lot 5): speaking to the assistant while it works.
 *
 *   - « Appuyer pour parler » by default: the microphone is heard only while
 *     the Speak button or F9 is held. Open microphone is an option; it is the
 *     one that works while the agent works in another window.
 *   - The microphone indicator stays visible whenever the microphone is open.
 *   - « stop », « pause », « continue », « annule » are reflexes, recognized
 *     on this PC without any model: they act at once.
 *   - Any other sentence goes to the running task as an urgent instruction
 *     (lot 2), or becomes a new message when nothing runs.
 *   - Answers are read aloud with a Windows voice; the reading is cut as soon
 *     as the user speaks. Echo cancellation of the microphone, a higher
 *     threshold while the assistant speaks and a text check keep its own voice
 *     from triggering anything.
 *   - No audio is kept: each utterance is sent once to the local server and
 *     forgotten.
 * Uses globals of ai.js (state, chatAbort, pendingChatQueue, handleChatSubmit…). */
(() => {
    'use strict';
    const V = window.ZaalisVoice;
    if (!V) return;
    const STORE = 'zaalis.voiceLive';
    const prefs = (() => { try { return { mode: 'ptt', read: true, ...JSON.parse(localStorage.getItem(STORE) || '{}') }; } catch { return { mode: 'ptt', read: true }; } })();
    const savePrefs = () => { try { localStorage.setItem(STORE, JSON.stringify({ mode: prefs.mode, read: prefs.read })); } catch {} };
    const en = () => typeof state !== 'undefined' && state.language === 'en';
    const say = (fr, enText) => (en() ? enText : fr);
    const toast = (title, text) => window.showToast?.(title, text, { icon: '🎙', duration: 3500 });

    let on = false;
    let stream = null, captureCtx = null, processor = null, source = null;
    let held = false;
    const segmenter = new V.Segmenter();
    let lastLevel = 0;
    const metrics = []; // the last reactions, for the tests and the journal

    // ---------- Speaking --------------------------------------------------
    const speech = { ctx: null, gain: null, queue: [], current: null, text: '', until: 0, generation: 0 };
    function speaking() { return !!speech.current || speech.queue.length > 0; }
    function spokenText() { return speaking() || Date.now() < speech.until ? speech.text : ''; }
    function duck(level) { if (speech.gain) speech.gain.gain.setTargetAtTime(level, speech.ctx.currentTime, 0.02); }
    function stopSpeaking() {
        speech.generation++;
        speech.queue.length = 0;
        if (speech.current) { try { speech.current.stop(); } catch {} speech.current = null; }
        speech.until = Date.now() + 2500;
        segmenter.ducking = false;
        render();
    }
    async function fetchSpeech(sentence, generation) {
        const res = await fetch('/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: sentence, language: en() ? 'en' : 'fr' }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.audio || generation !== speech.generation) return null;
        const bytes = Uint8Array.from(atob(data.audio), (c) => c.charCodeAt(0));
        return speech.ctx.decodeAudioData(bytes.buffer);
    }
    async function speak(markdown) {
        const sentences = V.speakable(markdown);
        if (!sentences.length) return;
        stopSpeaking();
        const generation = speech.generation;
        if (!speech.ctx) { speech.ctx = new (window.AudioContext || window.webkitAudioContext)(); speech.gain = speech.ctx.createGain(); speech.gain.connect(speech.ctx.destination); }
        if (speech.ctx.state === 'suspended') await speech.ctx.resume().catch(() => {});
        speech.gain.gain.value = 1;
        speech.text = sentences.join(' ');
        // Every sentence is requested at once, in order: the first plays
        // while the next ones are synthesized.
        const buffers = sentences.map((sentence) => fetchSpeech(sentence, generation).catch(() => null));
        speech.queue.push(...buffers);
        segmenter.ducking = true;
        render();
        while (speech.queue.length && generation === speech.generation) {
            const buffer = await speech.queue.shift();
            if (!buffer || generation !== speech.generation) continue;
            const node = speech.ctx.createBufferSource();
            node.buffer = buffer; node.connect(speech.gain);
            speech.current = node;
            await new Promise((resolve) => { node.onended = resolve; node.start(); });
            if (speech.current === node) speech.current = null;
        }
        if (generation === speech.generation) { speech.until = Date.now() + 2500; segmenter.ducking = false; render(); }
    }

    // ---------- Acting on what was said -----------------------------------
    const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
        .then((res) => res.json().catch(() => ({}))).catch(() => ({}));
    function stopEverything(clearQueue) {
        stopSpeaking();
        post('/api/automation/stop');
        if (typeof chatAbort !== 'undefined' && chatAbort) chatAbort.abort();
        if (typeof agentAbort !== 'undefined' && agentAbort) agentAbort.abort();
        if (clearQueue && typeof pendingChatQueue !== 'undefined') pendingChatQueue.clear();
    }
    async function command(name, heard) {
        if (name === 'stop') { stopEverything(false); toast(say('« Stop »', '“Stop”'), say('Tâche et voix arrêtées.', 'Task and voice stopped.')); }
        else if (name === 'cancel') { stopEverything(true); toast(say('« Annule »', '“Cancel”'), say('Tâche annulée, messages en attente retirés.', 'Task cancelled, pending messages removed.')); }
        else if (name === 'pause') { stopSpeaking(); const r = await post('/api/automation/pause'); toast(say('« Pause »', '“Pause”'), r && r.state === 'paused' ? say('Le contrôle du PC attend. Dites « continue ».', 'PC control is waiting. Say “continue”.') : say('Voix coupée.', 'Voice stopped.')); }
        else if (name === 'resume') { const r = await post('/api/automation/resume'); toast(say('« Continue »', '“Continue”'), r && r.state === 'running' ? say('Le contrôle du PC reprend.', 'PC control resumes.') : say('Rien n’était en pause.', 'Nothing was paused.')); }
        return { action: name, heard };
    }
    async function instruction(text) {
        stopSpeaking();
        const queue = typeof pendingChatQueue !== 'undefined' ? pendingChatQueue : null;
        if (queue && queue.live) {
            const id = 'voice-' + Math.random().toString(36).slice(2, 10);
            const res = await fetch('/api/agent-steer', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: queue.live, text, urgent: true, id }) })
                .then((r) => r.json().catch(() => ({}))).catch((error) => ({ error: String(error) }));
            if (!res.error) { toast(say('Consigne dite', 'Spoken instruction'), text); return { action: 'steer', text }; }
        }
        if (typeof chatAbort !== 'undefined' && chatAbort && typeof queuePendingChat === 'function') {
            queuePendingChat(text); toast(say('En attente', 'Queued'), text); return { action: 'queued', text };
        }
        const input = document.getElementById('chat-input');
        if (!input || typeof handleChatSubmit !== 'function') return { action: 'none' };
        input.value = text; input.dispatchEvent(new Event('input'));
        handleChatSubmit();
        return { action: 'sent', text };
    }

    // One utterance cut by the segmenter. `spoken` is what the assistant was
    // saying when it began.
    async function utterance(samples, startedAt, spoken) {
        const wav = V.wav(samples);
        const bytes = new Uint8Array(wav);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        const sent = performance.now();
        const result = await post('/api/voice/utterance', { audio: btoa(binary), language: en() ? 'en' : 'fr' });
        const record = { at: Date.now(), speechMs: Math.round((samples.length / V.RATE) * 1000), serverMs: Math.round(performance.now() - sent), kind: result.kind || 'error', engine: result.engine || '' };
        let outcome = { action: 'none' };
        if (result.kind === 'command') outcome = await command(result.command, result.heard);
        else if (result.kind === 'text') {
            if (spoken && V.isEcho(result.text, spoken)) { outcome = { action: 'echo-ignored', text: result.text }; duck(1); }
            else outcome = await instruction(result.text);
        } else duck(1);
        record.action = outcome.action; record.text = result.text || result.heard || '';
        record.totalMs = Math.round(performance.now() - startedAt);
        metrics.push(record); if (metrics.length > 20) metrics.shift();
        return { ...record, command: result.command };
    }

    // Samples at 16 kHz, from the microphone or from a test.
    let utteranceStart = 0, utteranceSpoken = '';
    const inFlight = [];
    function feed(samples) {
        let power = 0;
        for (let i = 0; i < samples.length; i++) power += samples[i] * samples[i];
        lastLevel = Math.sqrt(power / Math.max(1, samples.length));
        for (const event of segmenter.push(samples)) handle(event);
    }
    function handle(event) {
        if (event.type === 'start') {
            utteranceStart = performance.now(); utteranceSpoken = spokenText();
            // Lowered at once; cut for good when it proves to be the user.
            if (speaking()) duck(0.25);
            render('listening');
        } else if (event.type === 'end') {
            const task = utterance(event.samples, utteranceStart, utteranceSpoken).finally(() => { inFlight.splice(inFlight.indexOf(task), 1); render(); });
            inFlight.push(task);
            render('thinking');
        } else { duck(1); render(); }
    }

    // ---------- Microphone ----------------------------------------------
    async function openMicrophone() {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        captureCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: V.RATE });
        source = captureCtx.createMediaStreamSource(stream);
        processor = captureCtx.createScriptProcessor(2048, 1, 1);
        processor.onaudioprocess = (event) => {
            if (!on) return;
            if (prefs.mode === 'open' || held) feed(Float32Array.from(event.inputBuffer.getChannelData(0)));
        };
        const silent = captureCtx.createGain(); silent.gain.value = 0;
        source.connect(processor); processor.connect(silent); silent.connect(captureCtx.destination);
    }
    function closeMicrophone() {
        if (processor) processor.onaudioprocess = null;
        try { source?.disconnect(); processor?.disconnect(); } catch {}
        captureCtx?.close().catch(() => {});
        stream?.getTracks().forEach((track) => track.stop());
        stream = captureCtx = processor = source = null;
        segmenter.reset();
    }
    async function setOn(next) {
        if (next === on) return;
        if (next) {
            try { await openMicrophone(); }
            catch (error) {
                const name = error && error.name;
                window.showToast?.('', name === 'NotAllowedError' ? say('Microphone bloqué : autorisez l’accès au micro dans Windows (Confidentialité › Microphone).', 'Microphone blocked: allow microphone access in Windows (Privacy › Microphone).')
                    : say('Aucun microphone utilisable.', 'No usable microphone.'), { icon: '!' });
                closeMicrophone(); return;
            }
            on = true;
            post('/api/voice/warm', { language: en() ? 'en' : 'fr' });
        } else { on = false; held = false; stopSpeaking(); closeMicrophone(); }
        render();
    }
    function press(down) {
        if (!on || prefs.mode !== 'ptt' || held === down) return;
        held = down;
        if (down && speaking()) duck(0.25);
        if (!down) for (const event of segmenter.flush()) handle(event);
        render(down ? 'listening' : undefined);
    }

    // ---------- Interface ------------------------------------------------
    const area = document.getElementById('chat-input')?.closest('.chat-input-area');
    const right = document.querySelector('#chat-voice-btn')?.parentElement;
    if (!area || !right) return;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'voice-btn voice-live-btn'; button.id = 'chat-voice-live-btn';
    button.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 10v4M7 6v12M11 3v18M15 7v10M19 10v4"/></svg>';
    right.insertBefore(button, document.getElementById('chat-voice-btn'));
    const bar = document.createElement('div');
    bar.className = 'voice-live-bar'; bar.hidden = true; bar.setAttribute('role', 'status');
    bar.innerHTML = '<span class="voice-live-dot" aria-hidden="true"></span><span class="voice-live-label"></span>'
        + '<button type="button" class="voice-live-talk"></button>'
        + '<button type="button" class="voice-live-mode"></button>'
        + '<button type="button" class="voice-live-read" aria-pressed="true"></button>'
        + '<button type="button" class="voice-live-off"></button>';
    area.prepend(bar);
    const $bar = (selector) => bar.querySelector(selector);

    let phaseHint = '';
    function render(hint) {
        if (hint !== undefined) phaseHint = hint;
        if (!inFlight.length && hint === undefined && phaseHint === 'thinking') phaseHint = '';
        button.classList.toggle('recording', on);
        button.setAttribute('aria-pressed', String(on));
        button.title = on ? say('Voix live active — cliquer pour couper le micro', 'Live voice on — click to turn the microphone off')
            : say('Voix live : parler à l’IA pendant qu’elle travaille', 'Live voice: talk to the AI while it works');
        bar.hidden = !on;
        bar.dataset.mode = prefs.mode;
        bar.dataset.phase = held || phaseHint === 'listening' ? 'listening' : inFlight.length ? 'thinking' : speaking() ? 'speaking' : 'idle';
        const label = $bar('.voice-live-label');
        label.textContent = bar.dataset.phase === 'listening' ? say('Je vous écoute…', 'Listening…')
            : bar.dataset.phase === 'thinking' ? say('Compris, un instant…', 'Got it, one moment…')
            : bar.dataset.phase === 'speaking' ? say('L’IA parle — parlez pour l’interrompre', 'The AI is speaking — speak to interrupt')
            : prefs.mode === 'open' ? say('Micro ouvert : dites « stop », « pause » ou une consigne', 'Microphone open: say “stop”, “pause” or an instruction')
            : say('Maintenez « Parler » ou F9 pour parler', 'Hold “Talk” or F9 to speak');
        const talk = $bar('.voice-live-talk');
        talk.hidden = prefs.mode !== 'ptt';
        talk.textContent = say('Parler', 'Talk');
        talk.classList.toggle('held', held);
        $bar('.voice-live-mode').textContent = prefs.mode === 'ptt' ? say('Micro ouvert', 'Open mic') : say('Appuyer pour parler', 'Push to talk');
        $bar('.voice-live-mode').title = prefs.mode === 'ptt' ? say('Écouter en continu (nécessaire quand l’IA travaille dans une autre fenêtre)', 'Listen continuously (needed while the AI works in another window)')
            : say('N’écouter que pendant l’appui', 'Listen only while held');
        const read = $bar('.voice-live-read');
        read.textContent = prefs.read ? say('Lecture des réponses : oui', 'Read answers: on') : say('Lecture des réponses : non', 'Read answers: off');
        read.setAttribute('aria-pressed', String(prefs.read));
        $bar('.voice-live-off').textContent = say('Couper', 'Turn off');
    }
    button.addEventListener('click', (e) => { e.stopPropagation(); setOn(!on); });
    const talk = $bar('.voice-live-talk');
    talk.addEventListener('pointerdown', (e) => { e.preventDefault(); talk.setPointerCapture?.(e.pointerId); press(true); });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) talk.addEventListener(type, () => press(false));
    window.addEventListener('keydown', (e) => { if (e.key === 'F9' && on) { e.preventDefault(); if (!e.repeat) press(true); } });
    window.addEventListener('keyup', (e) => { if (e.key === 'F9') press(false); });
    window.addEventListener('blur', () => press(false));
    $bar('.voice-live-mode').addEventListener('click', () => { prefs.mode = prefs.mode === 'ptt' ? 'open' : 'ptt'; held = false; segmenter.reset(); savePrefs(); render(); });
    $bar('.voice-live-read').addEventListener('click', () => { prefs.read = !prefs.read; if (!prefs.read) stopSpeaking(); savePrefs(); render(); });
    $bar('.voice-live-off').addEventListener('click', () => setOn(false));
    window.addEventListener('zaalis-conversation-change', () => stopSpeaking());
    render();

    window.ZaalisVoiceLive = {
        get on() { return on; },
        get speaking() { return speaking(); },
        get prefs() { return { ...prefs }; },
        metrics,
        setOn,
        // An answer of the assistant has arrived: read it if live voice is on.
        answered(markdown) { if (on && prefs.read) speak(markdown).catch(() => {}); },
        speak, stopSpeaking, feed, press,
        // For tests: waits until every utterance in flight has been handled.
        settle: () => Promise.all(inFlight.slice()),
        level: () => lastLevel,
    };
})();
