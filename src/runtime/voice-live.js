'use strict';

// Live voice (lot 5): talking to the agent while it works, entirely on this PC.
//
//   utterance  one stretch of speech cut by the client (voice activity
//              detection in the page, echo cancellation of the microphone):
//              a short command ("stop", "pause", "continue", "annule") is
//              recognized by Windows' own speech engine against a closed
//              grammar, in milliseconds, without any model; anything else is
//              transcribed by whisper.cpp (voice-stt.js) and becomes an
//              instruction for the running turn, or a new message.
//   speak      the answer read aloud by a Windows voice (System.Speech, the
//              voices installed with Windows; no GPL engine such as espeak-ng).
//
// Both Windows engines run in resident PowerShell processes, started on first
// use, so a command costs no process start. Audio travels in memory: nothing
// is written to disk here (whisper reads a temporary file that voice-stt.js
// deletes at once), and nothing is kept.
const { spawn } = require('child_process');
const readline = require('readline');
const voiceStt = require('./voice-stt');

// A command is a short utterance: longer speech is a sentence, even if the
// grammar engine forces it onto a command word.
const COMMAND_MAX_SECONDS = 2.5;
const COMMAND_MIN_CONFIDENCE = 0.8;
const MAX_SPEAK_CHARS = 1200;

// The reflexes, as they may be said (French first, then English).
const COMMAND_PHRASES = {
  stop: ['stop', 'stoppe', 'arrête', 'arrête-toi', 'arrête tout', 'stop stop', 'halte', 'stop it'],
  pause: ['pause', 'attends', 'attends une seconde', 'une seconde', 'wait', 'hold on'],
  resume: ['continue', 'reprends', 'vas-y', 'c\'est bon', 'go on', 'resume', 'go ahead'],
  cancel: ['annule', 'laisse tomber', 'oublie', 'cancel', 'never mind'],
};

function normalize(text) {
  return String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[’']/g, '\'').replace(/[^a-z0-9' -]+/g, ' ').replace(/\s+/g, ' ').trim();
}
const COMMAND_INDEX = new Map(Object.entries(COMMAND_PHRASES).flatMap(([command, phrases]) => phrases.map((phrase) => [normalize(phrase), command])));

// The command a transcript says, if it says nothing else ("Stop." -> stop;
// "stop the music" -> null: that is an instruction, not a reflex).
function commandOf(text) {
  return COMMAND_INDEX.get(normalize(text)) || null;
}

// Whether a transcript is the assistant's own voice coming back through the
// speakers: most of its words belong to what is being (or was just) read
// aloud. Echo cancellation removes most of it; this catches the rest.
function isEcho(heard, spoken) {
  const words = normalize(heard).split(' ').filter((word) => word.length > 1);
  if (!words.length || !spoken) return false;
  const said = new Set(normalize(spoken).split(' '));
  const shared = words.filter((word) => said.has(word)).length;
  return shared / words.length >= 0.6;
}

const ENGINE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$mode = $env:ZAALIS_VOICE_MODE
function Reply($value) { [Console]::Out.WriteLine(($value | ConvertTo-Json -Compress -Depth 4)); [Console]::Out.Flush() }

if ($mode -eq 'listen') {
  $phrases = $env:ZAALIS_VOICE_PHRASES | ConvertFrom-Json
  $installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
  $recognizer = $installed | Where-Object { $_.Culture.Name -eq $env:ZAALIS_VOICE_CULTURE } | Select-Object -First 1
  if (-not $recognizer) { $recognizer = $installed | Select-Object -First 1 }
  if (-not $recognizer) { Reply @{ ready = $false; error = 'no-recognizer' }; exit 0 }
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($recognizer)
  $choices = New-Object System.Speech.Recognition.Choices
  foreach ($entry in $phrases.PSObject.Properties) {
    foreach ($phrase in $entry.Value) { $choices.Add((New-Object System.Speech.Recognition.SemanticResultValue($phrase, $entry.Name)).ToGrammarBuilder()) }
  }
  $builder = New-Object System.Speech.Recognition.GrammarBuilder
  $builder.Culture = $recognizer.Culture
  $builder.Append($choices)
  $engine.LoadGrammar((New-Object System.Speech.Recognition.Grammar($builder)))
  Reply @{ ready = $true; culture = $recognizer.Culture.Name }
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    $request = $null
    try {
      $request = $line | ConvertFrom-Json
      $watch = [Diagnostics.Stopwatch]::StartNew()
      $memory = New-Object System.IO.MemoryStream (,[Convert]::FromBase64String($request.audio))
      $engine.SetInputToWaveStream($memory)
      $result = $engine.Recognize()
      $engine.SetInputToNull(); $memory.Dispose()
      if ($result) { Reply @{ id = $request.id; command = [string]$result.Semantics.Value; heard = $result.Text; confidence = [Math]::Round($result.Confidence, 3); ms = $watch.ElapsedMilliseconds } }
      else { Reply @{ id = $request.id; command = $null; ms = $watch.ElapsedMilliseconds } }
    } catch {
      try { $engine.SetInputToNull() } catch {}
      Reply @{ id = $(if ($request) { $request.id } else { $null }); error = $_.Exception.Message }
    }
  }
} else {
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $voices = @($synth.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { @{ name = $_.VoiceInfo.Name; culture = $_.VoiceInfo.Culture.Name; gender = [string]$_.VoiceInfo.Gender } })
  Reply @{ ready = $true; voices = $voices }
  $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(22050, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    $request = $null
    try {
      $request = $line | ConvertFrom-Json
      $watch = [Diagnostics.Stopwatch]::StartNew()
      $voice = $voices | Where-Object { $_.name -eq $request.voice } | Select-Object -First 1
      if (-not $voice) { $voice = $voices | Where-Object { $_.culture -eq $request.culture } | Select-Object -First 1 }
      if (-not $voice) { $voice = $voices | Where-Object { $_.culture.StartsWith($request.culture.Substring(0, 2)) } | Select-Object -First 1 }
      if ($voice) { $synth.SelectVoice($voice.name) }
      $synth.Rate = [Math]::Max(-10, [Math]::Min(10, [int]$request.rate))
      $memory = New-Object System.IO.MemoryStream
      $synth.SetOutputToAudioStream($memory, $format)
      $synth.Speak([string]$request.text)
      $synth.SetOutputToNull()
      $pcm = $memory.ToArray(); $memory.Dispose()
      Reply @{ id = $request.id; pcm = [Convert]::ToBase64String($pcm); rate = 22050; voice = $(if ($voice) { $voice.name } else { '' }); ms = $watch.ElapsedMilliseconds }
    } catch {
      try { $synth.SetOutputToNull() } catch {}
      Reply @{ id = $(if ($request) { $request.id } else { $null }); error = $_.Exception.Message }
    }
  }
}
`;

// One resident PowerShell engine: JSON lines in, JSON lines out, the first
// line saying whether it is ready.
class ResidentEngine {
  constructor(mode, env = {}) { this.mode = mode; this.env = env; this.child = null; this.pending = new Map(); this.nextId = 1; this.ready = null; }

  start() {
    if (this.child) return this.ready;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ENGINE_SCRIPT],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, ZAALIS_VOICE_MODE: this.mode, ...this.env } });
    this.child = child;
    child.stdin.on('error', () => {});
    child.unref(); child.stdin.unref?.(); child.stdout.unref?.();
    let markReady;
    this.ready = new Promise((resolve) => { markReady = resolve; });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let message; try { message = JSON.parse(line.replace(/^﻿/, '')); } catch { return; }
      if (message.ready !== undefined && message.id === undefined) { this.info = message; markReady(message.ready === true); return; }
      const entry = this.pending.get(message.id);
      if (entry) { this.pending.delete(message.id); entry(message); }
    });
    const gone = () => {
      if (this.child !== child) return;
      this.child = null; markReady(false);
      for (const [id, entry] of this.pending) { this.pending.delete(id); entry({ error: 'voice-engine-stopped' }); }
    };
    child.once('exit', gone); child.once('error', gone);
    return this.ready;
  }

  async request(payload, timeout = 15000) {
    // The engine never keeps Node alive by itself; this timer does while a
    // request waits (its own start included).
    let startTimer;
    const ready = await Promise.race([this.start(), new Promise((resolve) => { startTimer = setTimeout(() => resolve(false), 20000); })]);
    clearTimeout(startTimer);
    if (!ready || !this.child) return { error: (this.info && this.info.error) || 'voice-engine-unavailable' };
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ error: 'voice-engine-timeout' }); }, timeout);
      this.pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
      try { this.child.stdin.write(JSON.stringify({ id, ...payload }) + '\n'); }
      catch { clearTimeout(timer); this.pending.delete(id); resolve({ error: 'voice-engine-stopped' }); }
    });
  }

  stop() { if (this.child) { try { this.child.kill(); } catch {} } this.child = null; }
}

// A WAV around raw 16-bit mono PCM.
function wavOf(pcm, rate) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii'); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii'); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii'); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const CULTURES = { fr: 'fr-FR', en: 'en-US' };

// `stt`: the dictation service (voice-stt.js). The other options replace the
// Windows engines in tests.
function create({ stt, platform = process.platform, listener, speaker } = {}) {
  const listeners = new Map();
  const listenerFor = (lang) => {
    if (listener) return listener;
    const culture = CULTURES[lang] || 'fr-FR';
    if (!listeners.has(culture)) listeners.set(culture, new ResidentEngine('listen', { ZAALIS_VOICE_CULTURE: culture, ZAALIS_VOICE_PHRASES: JSON.stringify(COMMAND_PHRASES) }));
    return listeners.get(culture);
  };
  let speakerEngine = speaker || null;
  const speakerOf = () => (speakerEngine = speakerEngine || new ResidentEngine('speak'));

  // One utterance: { kind: 'command', command } | { kind: 'text', text } |
  // { kind: 'silence' }, with what each step cost.
  async function utterance({ audio, language } = {}) {
    const started = Date.now();
    const lang = language === 'en' ? 'en' : 'fr';
    const wav = voiceStt.parseWav(audio);
    if (wav.seconds < 0.15 || voiceStt.peakLevel(audio, wav) < 0.005) return { kind: 'silence', ms: Date.now() - started };
    let grammar = null;
    if (wav.seconds <= COMMAND_MAX_SECONDS && (platform === 'win32' || listener)) {
      grammar = await listenerFor(lang).request({ audio: audio.toString('base64') }, 5000);
      if (grammar && grammar.command && Number(grammar.confidence) >= COMMAND_MIN_CONFIDENCE) {
        return { kind: 'command', command: grammar.command, heard: grammar.heard, confidence: grammar.confidence, engine: 'windows-grammar', ms: Date.now() - started };
      }
    }
    const transcript = await stt.transcribe({ audio, language: lang, fast: true });
    const text = String(transcript.text || '').trim();
    if (!text) return { kind: 'silence', ms: Date.now() - started };
    // The grammar missed it (or there is none): a bare command word still is one.
    const command = commandOf(text);
    if (command) return { kind: 'command', command, heard: text, engine: transcript.engine, ms: Date.now() - started };
    return { kind: 'text', text, engine: transcript.engine, ms: Date.now() - started, ...(grammar && grammar.error ? { grammarError: grammar.error } : {}) };
  }

  // A sentence read aloud: a WAV the page plays (and cuts at once when the
  // user starts to speak).
  async function speak({ text, language, voice, rate = 1 } = {}) {
    const said = String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_SPEAK_CHARS);
    if (!said) throw Object.assign(new Error('texte requis'), { status: 400 });
    if (platform !== 'win32' && !speaker) throw Object.assign(new Error('Synthèse vocale indisponible sur ce système.'), { status: 409, code: 'tts-unavailable' });
    const reply = await speakerOf().request({ text: said, culture: CULTURES[language] || 'fr-FR', voice: voice || '', rate }, 30000);
    if (reply.error) throw Object.assign(new Error(reply.error), { status: 500, code: 'tts-failed' });
    return { audio: wavOf(Buffer.from(reply.pcm || '', 'base64'), reply.rate || 22050), voice: reply.voice, ms: reply.ms };
  }

  async function voices() {
    if (platform !== 'win32' && !speaker) return [];
    const engine = speakerOf();
    const ready = await engine.start();
    return ready && engine.info && Array.isArray(engine.info.voices) ? engine.info.voices : [];
  }

  // Starts the resident engines ahead of the first utterance (turning live
  // voice on), so even the first "stop" is fast.
  function warm(language) {
    if (platform !== 'win32' && !listener) return Promise.resolve(false);
    return Promise.all([listenerFor(language === 'en' ? 'en' : 'fr').start(), speakerOf().start()]).then((ready) => ready.every(Boolean));
  }

  function stop() { for (const engine of listeners.values()) engine.stop(); if (speakerEngine) speakerEngine.stop(); }

  return { utterance, speak, voices, warm, stop };
}

module.exports = { create, commandOf, isEcho, normalize, COMMAND_PHRASES, ResidentEngine, wavOf };
