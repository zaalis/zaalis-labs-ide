// ==========================================================
//  VOICE DICTATION (SPEECH-TO-TEXT)
// ==========================================================
// The microphone is recorded here and transcribed on this PC by the local
// server (/api/stt, whisper.cpp). The browser's own SpeechRecognition cannot be
// used: the embedded WebView exposes the API but has no speech service behind
// it, so a click on the microphone used to fail without a word.
const DICTATION_SAMPLE_RATE = 16000;
const DICTATION_MAX_MS = 3 * 60 * 1000;
// The speech model is downloaded once; the user is told a single time that
// Windows' recognizer stands in until it is there.
let dictationModelNoticeShown = false;

// Any recorded audio as the 16 kHz mono 16-bit WAV the server expects.
async function dictationWav(blob) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const decoder = new AudioCtx();
    let decoded;
    try { decoded = await decoder.decodeAudioData(await blob.arrayBuffer()); }
    finally { decoder.close().catch(() => {}); }
    const frames = Math.max(1, Math.ceil(decoded.duration * DICTATION_SAMPLE_RATE));
    const offline = new OfflineAudioContext(1, frames, DICTATION_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    const samples = (await offline.startRendering()).getChannelData(0);
    const wav = new DataView(new ArrayBuffer(44 + samples.length * 2));
    const ascii = (offset, text) => { for (let i = 0; i < text.length; i++) wav.setUint8(offset + i, text.charCodeAt(i)); };
    ascii(0, 'RIFF'); wav.setUint32(4, 36 + samples.length * 2, true); ascii(8, 'WAVE');
    ascii(12, 'fmt '); wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 1, true);
    wav.setUint32(24, DICTATION_SAMPLE_RATE, true); wav.setUint32(28, DICTATION_SAMPLE_RATE * 2, true);
    wav.setUint16(32, 2, true); wav.setUint16(34, 16, true);
    ascii(36, 'data'); wav.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
        const value = Math.max(-1, Math.min(1, samples[i]));
        wav.setInt16(44 + i * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
    }
    return new Blob([wav.buffer], { type: 'audio/wav' });
}
function dictationBase64(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(',') + 1));
        reader.onerror = () => reject(reader.error || new Error('read'));
        reader.readAsDataURL(blob);
    });
}

function setupVoiceRecognition(btnId, textareaId) {
    const btn = $('#' + btnId);
    const textarea = $('#' + textareaId);
    if (!btn || !textarea) return;
    const area = textarea.closest('.chat-input-area');

    const supported = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder
        && (window.AudioContext || window.webkitAudioContext) && window.OfflineAudioContext);
    if (!supported) {
        btn.style.display = 'none';
        return;
    }

    const say = (fr, en) => (state.language === 'en' ? en : fr);
    const notify = message => { if (typeof showToast === 'function') showToast('', message, { icon: '!', duration: 6000 }); };

    // 'idle' | 'starting' | 'recording' | 'transcribing'
    let phase = 'idle';
    let recorder = null;
    let stream = null;
    let limit = null;
    let audioContext = null;
    let frame = null;
    let requestId = 0;
    let transcriptController = null;
    let finishAction = 'draft';

    const overlay = document.createElement('div');
    overlay.className = 'voice-capture';
    overlay.hidden = true;
    overlay.setAttribute('role', 'group');
    overlay.setAttribute('aria-label', say(uiText('Dictée vocale'), 'Voice dictation'));
    const action = (name, title, svg) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `voice-capture-action voice-capture-${name}`;
        button.title = title;
        button.setAttribute('aria-label', title);
        button.innerHTML = svg;
        return button;
    };
    const cancel = action('cancel', say(uiText('Annuler la dictée'), 'Cancel dictation'), '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>');
    const stop = action('stop', say(uiText('Arrêter et écrire le texte'), 'Stop and insert text'), '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>');
    const send = action('send', say(uiText('Transcrire et envoyer'), 'Transcribe and send'), '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5m-7 7 7-7 7 7"/></svg>');
    const waveform = document.createElement('div');
    waveform.className = 'voice-capture-wave';
    waveform.setAttribute('aria-hidden', 'true');
    const bars = Array.from({ length: 88 }, () => {
        const bar = document.createElement('i');
        waveform.appendChild(bar);
        return bar;
    });
    overlay.append(cancel, waveform, stop, send);
    area.appendChild(overlay);

    function stopVisualizer() {
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        if (audioContext) audioContext.close().catch(() => {});
        audioContext = null;
    }
    function startVisualizer(media) {
        try {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            audioContext = new AudioCtx();
            const analyser = audioContext.createAnalyser();
            analyser.fftSize = 1024;
            analyser.smoothingTimeConstant = 0.7;
            audioContext.createMediaStreamSource(media).connect(analyser);
            const samples = new Uint8Array(analyser.fftSize);
            let previous = 0;
            bars.forEach(bar => { bar.style.height = '4px'; });
            const draw = () => {
                if (phase !== 'recording') return;
                analyser.getByteTimeDomainData(samples);
                let power = 0;
                for (const sample of samples) { const value = (sample - 128) / 128; power += value * value; }
                const level = Math.min(1, Math.sqrt(power / samples.length) * 7);
                previous = previous * 0.62 + level * 0.38;
                for (let i = 0; i < bars.length - 1; i++) bars[i].style.height = bars[i + 1].style.height;
                bars[bars.length - 1].style.height = `${Math.round(4 + previous * 25)}px`;
                frame = requestAnimationFrame(draw);
            };
            frame = requestAnimationFrame(draw);
        } catch { stopVisualizer(); }
    }

    function setPhase(next) {
        phase = next;
        const active = next !== 'idle';
        area.classList.toggle('voice-capture-active', active);
        overlay.hidden = !active;
        stop.disabled = next !== 'recording';
        send.disabled = next !== 'recording';
        waveform.classList.toggle('voice-capture-waiting', next === 'transcribing' || next === 'starting');
        btn.classList.toggle('recording', next === 'recording');
        btn.classList.toggle('transcribing', next === 'transcribing');
        btn.setAttribute('aria-pressed', String(next === 'recording'));
        textarea.classList.toggle('recording-text', next === 'recording' || next === 'transcribing');
        btn.title = next === 'recording' ? say(uiText('Enregistrement… cliquer pour arrêter'), 'Recording… click to stop')
            : next === 'transcribing' ? say(uiText('Transcription en cours…'), 'Transcribing…')
            : say(uiText('Activer la dictée vocale'), 'Start voice dictation');
    }
    function releaseMicrophone() {
        clearTimeout(limit);
        stopVisualizer();
        if (stream) stream.getTracks().forEach(track => track.stop());
        stream = null;
        recorder = null;
    }

    async function transcribe(blob, action, id) {
        setPhase('transcribing');
        transcriptController = new AbortController();
        try {
            if (!blob.size) throw Object.assign(new Error('empty'), { quiet: true });
            const audio = await dictationBase64(await dictationWav(blob));
            if (id !== requestId) return;
            const res = await fetch('/api/stt', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ audio, language: state.language === 'en' ? 'en' : 'fr' }),
                signal: transcriptController.signal
            });
            const data = await res.json().catch(() => ({}));
            if (id !== requestId) return;
            if (!res.ok) throw new Error(data.hint || data.error || say(uiText('La transcription a échoué.'), 'Transcription failed.'));
            if (data.pull && !dictationModelNoticeShown) {
                dictationModelNoticeShown = true;
                const percent = data.pull.total ? Math.floor(data.pull.completed / data.pull.total * 100) : 0;
                notify(say(`Le modèle de dictée se télécharge (${percent} %). En attendant, la reconnaissance vocale de Windows, moins précise, est utilisée.`,
                    `The dictation model is downloading (${percent}%). Until then the less accurate Windows recognizer is used.`));
            }
            const heard = String(data.text || '').trim();
            if (!heard) throw Object.assign(new Error('silence'), { quiet: true });
            // Appended to what the field holds now: the user may have typed meanwhile.
            const current = textarea.value;
            textarea.value = current + (current && !/\s$/.test(current) ? ' ' : '') + heard;
            autoGrow(textarea);
            textarea.dispatchEvent(new Event('input'));
            setPhase('idle');
            if (action === 'send') {
                if (textareaId === 'chat-input') handleChatSubmit();
                else handleAgentsSubmit();
            } else textarea.focus();
        } catch (error) {
            if (id === requestId && error.name !== 'AbortError') notify(error.quiet ? say(uiText('Aucune parole détectée.'), 'No speech detected.')
                : (error.message || say(uiText('La transcription a échoué.'), 'Transcription failed.')));
        } finally {
            if (id === requestId) { transcriptController = null; setPhase('idle'); }
        }
    }

    async function startRecording() {
        const id = ++requestId;
        setPhase('starting');
        try {
            const media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
            if (id !== requestId) { media.getTracks().forEach(track => track.stop()); return; }
            stream = media;
        } catch (error) {
            if (id !== requestId) return;
            setPhase('idle');
            const name = error && error.name;
            notify(name === 'NotFoundError' || name === 'OverconstrainedError' ? say(uiText('Aucun microphone détecté sur ce PC.'), 'No microphone found on this PC.')
                : name === 'NotAllowedError' || name === 'SecurityError' ? say(uiText('Microphone bloqué : autorisez l’accès au micro pour les applications de bureau (Paramètres Windows › Confidentialité et sécurité › Microphone).'), 'Microphone blocked: allow microphone access for desktop apps (Windows Settings › Privacy & security › Microphone).')
                : say(uiText('Le microphone est inutilisable pour le moment (déjà pris par une autre application ?).'), 'The microphone cannot be used right now (in use by another app?).'));
            return;
        }
        const chunks = [];
        try {
            recorder = new MediaRecorder(stream);
        } catch (error) {
            releaseMicrophone();
            setPhase('idle');
            notify(say(uiText('L’enregistrement audio n’est pas disponible.'), 'Audio recording is not available.'));
            return;
        }
        const activeRecorder = recorder;
        activeRecorder.addEventListener('dataavailable', event => { if (id === requestId && event.data && event.data.size) chunks.push(event.data); });
        activeRecorder.addEventListener('stop', () => {
            // MediaRecorder dispatches stop asynchronously. An old cancelled
            // session must not release the microphone of a newer recording.
            if (id !== requestId) return;
            const blob = new Blob(chunks, { type: activeRecorder.mimeType || 'audio/webm' });
            releaseMicrophone();
            if (finishAction !== 'cancel') transcribe(blob, finishAction, id);
        }, { once: true });
        activeRecorder.addEventListener('error', () => {
            if (id !== requestId) return;
            cancelRecording();
            notify(say(uiText('L’enregistrement audio a été interrompu.'), 'Audio recording was interrupted.'));
        });
        try { activeRecorder.start(); }
        catch { releaseMicrophone(); setPhase('idle'); notify(say(uiText('L’enregistrement audio n’est pas disponible.'), 'Audio recording is not available.')); return; }
        setPhase('recording');
        startVisualizer(stream);
        // Lets the server fetch its speech model while the user is speaking.
        fetch('/api/voice-status').catch(() => {});
        limit = setTimeout(() => stopRecording('draft'), DICTATION_MAX_MS);
    }

    function stopRecording(action = 'draft') {
        if (phase !== 'recording' || !recorder) return;
        finishAction = action;
        clearTimeout(limit);
        try { recorder.stop(); setPhase('transcribing'); } catch { releaseMicrophone(); setPhase('idle'); }
    }

    function cancelRecording() {
        requestId++;
        if (transcriptController) transcriptController.abort();
        transcriptController = null;
        finishAction = 'cancel';
        if (recorder && recorder.state !== 'inactive') try { recorder.stop(); } catch { /* already stopped */ }
        releaseMicrophone();
        setPhase('idle');
        textarea.focus();
    }

    cancel.addEventListener('click', cancelRecording);
    stop.addEventListener('click', () => stopRecording('draft'));
    send.addEventListener('click', () => stopRecording('send'));
    window.addEventListener('zaalis-conversation-change', () => { if (phase !== 'idle') cancelRecording(); });

    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (phase === 'recording') stopRecording('draft');
        else if (phase === 'idle') startRecording();
    });
    setPhase('idle');
}

// Initialize Voice Recognition
setupVoiceRecognition('chat-voice-btn', 'chat-input');
setupVoiceRecognition('agents-voice-btn', 'agents-input');

