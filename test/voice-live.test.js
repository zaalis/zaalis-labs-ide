'use strict';

// Live voice, server side (lot 5): reflexes, sentences, echo, reading aloud.
const test = require('node:test');
const assert = require('node:assert/strict');
const voiceLive = require('../src/runtime/voice-live');
const voiceStt = require('../src/runtime/voice-stt');

// A 16 kHz mono PCM WAV holding a tone of the given amplitude and length.
function tone(seconds, amplitude = 0.5) {
  const frames = Math.round(seconds * 16000);
  const pcm = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 8) * amplitude * 32767), i * 2);
  return voiceLive.wavOf(pcm, 16000);
}
const fakeListener = (reply) => { const calls = []; return { calls, request: async (payload) => { calls.push(payload); return reply; }, start: async () => true, stop() {} }; };
const fakeStt = (text) => { const calls = []; return { calls, transcribe: async (call) => { calls.push(call); return { text, engine: 'whisper' }; } }; };

test('command words are recognized alone, never inside a sentence', () => {
  for (const [said, command] of [['Stop.', 'stop'], ['Arrête !', 'stop'], ['arrête-toi', 'stop'], ['Pause', 'pause'], ['Attends.', 'pause'],
    ['Continue.', 'resume'], ['Vas-y', 'resume'], ['C’est bon.', 'resume'], ['Annule', 'cancel'], ['Laisse tomber.', 'cancel'], ['Never mind', 'cancel']]) {
    assert.equal(voiceLive.commandOf(said), command, said);
  }
  for (const said of ['Stop la musique', 'Continue à remplir le formulaire', 'Mets plutôt Alice', '', 'pause café demain']) {
    assert.equal(voiceLive.commandOf(said), null, said);
  }
});

test('the assistant’s own words coming back are recognized as echo', () => {
  const spoken = 'Je vais ouvrir le formulaire, remplir le champ nom avec Alice, puis cliquer sur valider.';
  assert.equal(voiceLive.isEcho('remplir le champ nom avec Alice', spoken), true);
  assert.equal(voiceLive.isEcho('Non, mets plutôt Bob dans le prénom', spoken), false);
  assert.equal(voiceLive.isEcho('Non, mets plutôt Bob', ''), false);
});

test('a short utterance recognized by the grammar is a reflex, without whisper', async () => {
  const listener = fakeListener({ command: 'stop', heard: 'arrête', confidence: 0.93 });
  const stt = fakeStt('ne doit pas servir');
  const live = voiceLive.create({ stt, listener, platform: 'win32' });
  const result = await live.utterance({ audio: tone(0.6), language: 'fr' });
  assert.equal(result.kind, 'command');
  assert.equal(result.command, 'stop');
  assert.equal(result.engine, 'windows-grammar');
  assert.equal(stt.calls.length, 0);
  assert.equal(listener.calls.length, 1);
});

test('a sentence goes to whisper (short window), and becomes an instruction', async () => {
  const listener = fakeListener({ command: null });
  const stt = fakeStt(' Mets plutôt Alice dans le champ nom. ');
  const live = voiceLive.create({ stt, listener, platform: 'win32' });
  const result = await live.utterance({ audio: tone(1.5), language: 'fr' });
  assert.deepEqual({ kind: result.kind, text: result.text }, { kind: 'text', text: 'Mets plutôt Alice dans le champ nom.' });
  assert.equal(stt.calls[0].fast, true);
  // A long utterance is never forced onto a command word by the grammar.
  await live.utterance({ audio: tone(3), language: 'fr' });
  assert.equal(listener.calls.length, 1);
  assert.equal(stt.calls.length, 2);
});

test('a doubtful grammar match is checked by whisper; a bare command word still acts', async () => {
  const listener = fakeListener({ command: 'pause', heard: 'pause', confidence: 0.4 });
  const live = voiceLive.create({ stt: fakeStt('Pause.'), listener, platform: 'win32' });
  const result = await live.utterance({ audio: tone(0.5), language: 'fr' });
  assert.equal(result.kind, 'command');
  assert.equal(result.command, 'pause');
  assert.equal(result.engine, 'whisper');
  const other = voiceLive.create({ stt: fakeStt('Passe au suivant.'), listener, platform: 'win32' });
  assert.equal((await other.utterance({ audio: tone(0.5), language: 'fr' })).kind, 'text');
});

test('silence and noise reach no engine', async () => {
  const listener = fakeListener({ command: 'stop', confidence: 1 });
  const stt = fakeStt('Sous-titres réalisés par la communauté');
  const live = voiceLive.create({ stt, listener, platform: 'win32' });
  assert.equal((await live.utterance({ audio: tone(1, 0.001) })).kind, 'silence');
  assert.equal((await live.utterance({ audio: tone(0.05) })).kind, 'silence');
  assert.equal(listener.calls.length + stt.calls.length, 0);
  assert.throws(() => voiceStt.parseWav(Buffer.from('nope')), /WAV/);
});

test('without a Windows recognizer, whisper alone recognizes the reflexes', async () => {
  const stt = fakeStt('Stop.');
  const live = voiceLive.create({ stt, platform: 'linux' });
  const result = await live.utterance({ audio: tone(0.5) });
  assert.deepEqual({ kind: result.kind, command: result.command }, { kind: 'command', command: 'stop' });
  await assert.rejects(live.speak({ text: 'Bonjour' }), (error) => error.code === 'tts-unavailable' && error.status === 409);
  assert.deepEqual(await live.voices(), []);
});

test('speech is returned as a WAV of the synthesized samples', async () => {
  const pcm = Buffer.alloc(4410 * 2, 1);
  const calls = [];
  const speaker = { request: async (payload) => { calls.push(payload); return { pcm: pcm.toString('base64'), rate: 22050, voice: 'Voix test' }; }, start: async () => true, stop() {} };
  const live = voiceLive.create({ stt: fakeStt(''), speaker, platform: 'linux' });
  const spoken = await live.speak({ text: '  D’accord,\n je ralentis. ', language: 'fr' });
  assert.equal(spoken.voice, 'Voix test');
  const wav = voiceStt.parseWav(spoken.audio);
  assert.equal(wav.sampleRate, 22050);
  assert.equal(wav.frames, 4410);
  assert.equal(calls[0].text, 'D’accord, je ralentis.');
  assert.equal(calls[0].culture, 'fr-FR');
  await assert.rejects(live.speak({ text: '   ' }), (error) => error.status === 400);
});

// The real Windows engines: the voice of Windows says the words, the command
// grammar hears them. Nothing leaves the PC.
test('Windows: a spoken "stop" is a reflex in well under a second; the assistant’s sentence is not', { skip: process.platform !== 'win32' }, async (t) => {
  const stt = fakeStt('Je clique sur valider puis je vérifie le résultat.');
  const live = voiceLive.create({ stt });
  t.after(() => live.stop());
  if (!(await live.warm('fr'))) return t.skip('no French recognizer or voice installed');
  const stopWav = (await live.speak({ text: 'Stop.', language: 'fr' })).audio;
  const sentence = (await live.speak({ text: 'Je clique sur valider puis je vérifie le résultat.', language: 'fr' })).audio;
  const timings = [];
  for (const word of ['Stop.', 'Arrête.', 'Pause.', 'Continue.', 'Annule.']) {
    const audio = word === 'Stop.' ? stopWav : (await live.speak({ text: word, language: 'fr' })).audio;
    const started = Date.now();
    const result = await live.utterance({ audio, language: 'fr' });
    timings.push(Date.now() - started);
    assert.equal(result.kind, 'command', word);
    assert.equal(result.command, voiceLive.commandOf(word), word);
    assert.equal(result.engine, 'windows-grammar', word);
  }
  assert.ok(Math.max(...timings) < 1000, `reflexes took ${timings.join(', ')} ms`);
  // The assistant's own sentence is not a command: it goes to transcription,
  // where the page recognizes it as echo.
  const echo = await live.utterance({ audio: sentence, language: 'fr' });
  assert.equal(echo.kind, 'text');
  assert.equal(voiceLive.isEcho(echo.text, 'Je clique sur valider puis je vérifie le résultat.'), true);
  assert.equal(stt.calls.length, 1);
});
