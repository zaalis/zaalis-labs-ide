'use strict';

// Live voice, page side (lot 5): cutting the microphone into utterances,
// reading answers aloud.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load() {
  const context = { window: {}, DataView, ArrayBuffer, Float32Array, Math };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../interface/script/voice-vad.js'), 'utf8'), context);
  return context.window.ZaalisVoice;
}
const V = load();
const RATE = 16000;
// A tone of `ms` milliseconds at RMS level about `level`.
const tone = (ms, level) => Float32Array.from({ length: Math.round((ms / 1000) * RATE) }, (_, i) => Math.sin(i / 6) * level * Math.SQRT2);
const silence = (ms, noise = 0.002) => Float32Array.from({ length: Math.round((ms / 1000) * RATE) }, () => (Math.random() * 2 - 1) * noise);
function run(segmenter, ...parts) {
  const events = [];
  for (const part of parts) for (let o = 0; o < part.length; o += 2048) events.push(...segmenter.push(part.subarray(o, o + 2048)));
  return events;
}

test('a short spoken word becomes one utterance, with its beginning', () => {
  const s = new V.Segmenter();
  const events = run(s, silence(500), tone(160, 0.1), silence(800));
  assert.deepEqual(events.map((e) => e.type), ['start', 'end']);
  const samples = events[1].samples;
  // The word is all there (pre-roll included) and the trailing silence is short.
  assert.ok(samples.length / RATE >= 0.16 && samples.length / RATE < 1.2, `${samples.length / RATE} s`);
});

test('a click or room noise is not speech', () => {
  const s = new V.Segmenter();
  assert.deepEqual(run(s, silence(500), tone(40, 0.3), silence(800)).map((e) => e.type), []);
  assert.deepEqual(run(s, silence(2000, 0.006)).map((e) => e.type), []);
});

test('while the assistant speaks, its quiet residue does not count; a real voice does', () => {
  const s = new V.Segmenter();
  run(s, silence(500));
  s.ducking = true;
  // What echo cancellation leaves of the assistant's voice: about -20 dB.
  assert.deepEqual(run(s, tone(1500, 0.02), silence(800)).map((e) => e.type), []);
  // The user speaking over it.
  assert.deepEqual(run(s, tone(300, 0.12), silence(800)).map((e) => e.type), ['start', 'end']);
  // The same quiet level counts once the assistant is silent.
  s.ducking = false;
  assert.deepEqual(run(s, tone(300, 0.02), silence(800)).map((e) => e.type), ['start', 'end']);
});

test('push-to-talk released mid-sentence ends the utterance at once', () => {
  const s = new V.Segmenter();
  const started = run(s, silence(300), tone(400, 0.1));
  assert.deepEqual(started.map((e) => e.type), ['start']);
  const ended = Array.from(s.flush());
  assert.deepEqual(ended.map((e) => e.type), ['end']);
  assert.equal(s.flush().length, 0);
});

test('a long monologue is cut so it never waits forever', () => {
  const s = new V.Segmenter({ maxMs: 2000 });
  const events = run(s, silence(300), tone(5000, 0.1));
  assert.ok(events.filter((e) => e.type === 'end').length >= 2);
});

test('answers are read without code, links, tables or the closing report', () => {
  const sentences = V.speakable('## Fait\n\nJ’ai rempli le **formulaire**. Voir [la doc](https://x.invalid/a).\n\n```js\nconsole.log(1)\n```\n| a | b |\n|---|---|\n\nTout est validé !\n\nMini rapport :\n- 3 clics');
  const text = sentences.join(' ');
  assert.match(text, /J’ai rempli le formulaire\./);
  assert.match(text, /Tout est validé/);
  for (const absent of ['console', 'https', '|', '**', '##', 'Mini rapport', 'clics']) assert.ok(!text.includes(absent), absent);
  // Short pieces are joined; a long answer is cut.
  assert.ok(V.speakable('Oui. Non. Peut-être.').length === 1);
  assert.ok(V.speakable('mot '.repeat(1000)).join(' ').length <= 1502);
});

test('utterances are sent as 16 kHz PCM WAV', () => {
  const buffer = Buffer.from(V.wav(Float32Array.from([0, 0.5, -1, 1])));
  assert.equal(buffer.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buffer.readUInt32LE(24), 16000);
  assert.deepEqual([0, 1, 2, 3].map((i) => buffer.readInt16LE(44 + i * 2)), [0, 16383, -32768, 32767]);
  assert.equal(V.isEcho('remplir le champ', 'je vais remplir le champ nom'), true);
});
