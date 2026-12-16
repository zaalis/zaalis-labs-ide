/* Live voice, the parts without a browser API (lot 5): cutting the microphone
 * into utterances, telling the assistant's own voice from the user's, and
 * turning an answer into sentences to read aloud. Loaded by the page, and by
 * the tests in a bare context. */
(() => {
    'use strict';
    const RATE = 16000;
    const FRAME = 320; // 20 ms

    // Voice activity by energy, against a noise floor that follows the room.
    // While the assistant speaks (`ducking`), speech must be louder and last
    // longer to count: what is left of its voice after echo cancellation must
    // not cut it off.
    class Segmenter {
        constructor(options = {}) {
            this.minLevel = options.minLevel ?? 0.012;
            this.ratio = options.ratio ?? 3.5;
            // Speech starts when enough of the last `windowMs` is loud (a
            // short "stop" has barely 150 ms of voiced sound).
            this.windowMs = options.windowMs ?? 200;
            this.startMs = options.startMs ?? 60;
            this.duckedStartMs = options.duckedStartMs ?? 120;
            this.duckedFactor = options.duckedFactor ?? 2.5;
            this.endMs = options.endMs ?? 550;
            this.preRollMs = options.preRollMs ?? 240;
            this.maxMs = options.maxMs ?? 15000;
            this.minSpeechMs = options.minSpeechMs ?? 100;
            this.floor = options.floor ?? 0.004;
            this.ducking = false;
            this.reset();
        }
        reset() {
            this.pending = new Float32Array(0);
            this.history = [];      // recent frames, for the pre-roll
            this.speech = null;     // frames of the utterance in progress
            this.recent = []; this.quiet = 0; this.voiced = 0;
        }
        threshold() {
            const base = Math.max(this.minLevel, this.floor * this.ratio);
            return this.ducking ? base * this.duckedFactor : base;
        }
        // Samples at 16 kHz in; events out: { type: 'start' } when speech
        // begins, { type: 'end', samples } when an utterance is complete,
        // { type: 'drop' } when what started was too short to be speech.
        push(samples) {
            const events = [];
            const all = new Float32Array(this.pending.length + samples.length);
            all.set(this.pending); all.set(samples, this.pending.length);
            let offset = 0;
            for (; offset + FRAME <= all.length; offset += FRAME) this.frame(all.subarray(offset, offset + FRAME), events);
            this.pending = all.slice(offset);
            return events;
        }
        frame(frame, events) {
            let power = 0;
            for (let i = 0; i < frame.length; i++) power += frame[i] * frame[i];
            const level = Math.sqrt(power / frame.length);
            const copy = Float32Array.from(frame);
            const loud = level > this.threshold();
            const frameMs = (FRAME / RATE) * 1000;
            if (!this.speech) {
                // The floor learns from quiet frames only.
                if (!loud && level < this.floor * 4 + 0.002) this.floor = this.floor * 0.97 + level * 0.03;
                this.history.push(copy);
                if (this.history.length > Math.ceil(this.preRollMs / frameMs)) this.history.shift();
                this.recent.push(loud);
                if (this.recent.length > Math.ceil(this.windowMs / frameMs)) this.recent.shift();
                const loudFrames = this.recent.filter(Boolean).length;
                if (loud && loudFrames * frameMs >= (this.ducking ? this.duckedStartMs : this.startMs)) {
                    this.speech = this.history.slice();
                    this.history = [];
                    this.quiet = 0; this.voiced = loudFrames; this.recent = [];
                    events.push({ type: 'start' });
                }
                return;
            }
            this.speech.push(copy);
            if (loud) { this.quiet = 0; this.voiced++; } else this.quiet++;
            const lengthMs = this.speech.length * frameMs;
            if (this.quiet * frameMs >= this.endMs || lengthMs >= this.maxMs) this.finish(events);
        }
        // Ends the utterance in progress (push-to-talk released, mic closed).
        flush() {
            const events = [];
            if (this.speech) this.finish(events);
            return events;
        }
        finish(events) {
            const frameMs = (FRAME / RATE) * 1000;
            const frames = this.speech;
            const voicedMs = this.voiced * frameMs;
            this.speech = null; this.recent = []; this.quiet = 0; this.voiced = 0;
            if (voicedMs < this.minSpeechMs) { events.push({ type: 'drop' }); return; }
            const samples = new Float32Array(frames.length * FRAME);
            frames.forEach((frame, index) => samples.set(frame, index * FRAME));
            events.push({ type: 'end', samples });
        }
    }

    function normalize(text) {
        return String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
            .replace(/[’']/g, '\'').replace(/[^a-z0-9' -]+/g, ' ').replace(/\s+/g, ' ').trim();
    }
    // The assistant's own voice coming back: most words of what was heard
    // belong to what it is (or was just) saying.
    function isEcho(heard, spoken) {
        const words = normalize(heard).split(' ').filter((word) => word.length > 1);
        if (!words.length || !spoken) return false;
        const said = new Set(normalize(spoken).split(' '));
        return words.filter((word) => said.has(word)).length / words.length >= 0.6;
    }

    // An answer as it is read aloud: no code, tables, links or markup; the
    // closing report is left to the screen. Cut into sentences so the first
    // one plays while the next is synthesized.
    function speakable(markdown, maxChars = 1500) {
        let text = String(markdown || '');
        text = text.split(/\n\s*(?:\*\*)?(?:Mini rapport|Mini report)(?:\*\*)?\s*[:\n]/i)[0];
        text = text.replace(/```[\s\S]*?```/g, ' ').replace(/`([^`]*)`/g, '$1')
            .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
            .replace(/^\s*\|.*\|\s*$/gm, ' ').replace(/^\s{0,3}#{1,6}\s*/gm, '').replace(/^\s*[-*+]\s+/gm, '')
            .replace(/[*_~>#]+/g, '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim();
        if (text.length > maxChars) text = text.slice(0, maxChars).replace(/\s+\S*$/, '') + '…';
        const sentences = text.match(/[^.!?…]+[.!?…]+["»)]*|[^.!?…]+$/g) || [];
        const out = [];
        for (const sentence of sentences.map((part) => part.trim()).filter(Boolean)) {
            // Short pieces are joined so the voice does not stop every few words.
            if (out.length && (out[out.length - 1].length < 40 || sentence.length < 12) && out[out.length - 1].length + sentence.length < 240) out[out.length - 1] += ' ' + sentence;
            else out.push(sentence);
        }
        return out;
    }

    // 16 kHz mono float samples as the PCM 16-bit WAV the server expects.
    function wav(samples) {
        const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
        const ascii = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
        ascii(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); ascii(8, 'WAVE');
        ascii(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
        view.setUint32(24, RATE, true); view.setUint32(28, RATE * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
        ascii(36, 'data'); view.setUint32(40, samples.length * 2, true);
        for (let i = 0; i < samples.length; i++) {
            const value = Math.max(-1, Math.min(1, samples[i]));
            view.setInt16(44 + i * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
        }
        return view.buffer;
    }

    window.ZaalisVoice = { Segmenter, isEcho, normalize, speakable, wav, RATE };
})();
