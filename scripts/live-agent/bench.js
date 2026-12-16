#!/usr/bin/env node
'use strict';

// Reference tasks of the live agent (docs/reports/live-agent-journal.md).
//
//   node scripts/live-agent/bench.js [--runs 3] [--tasks app_validate,calc_multiply] [--label lot0] [--out file.json]
//
// Each task runs through the real stack: the IDE server, the Rust core, the
// `computer` tool and the Windows bridge, on windows this script opens itself
// (a small test application, Calculator) and closes afterwards. Notepad is
// left out on purpose: Windows 11 Notepad restores the user's previous tabs
// into any window it opens, so a test cannot keep to its own document. The "model" is a scripted pilot served as an
// OpenAI-compatible endpoint: it reads the tool results the way a model would
// (controls, OCR lines) and answers instantly, so the times measure the
// machinery, not a model's thinking. Every result is checked from outside the
// screen (the test application's state file, the saved file, Calculator's
// display read back).
//
// Safety: the Calculator task is skipped when Calculator is already open (it
// would be the user's); nothing else is touched.

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { call } = require('../../src/runtime/windows-computer');

const ROOT = path.resolve(__dirname, '..', '..');
const args = process.argv.slice(2);
const option = (name, fallback) => { const index = args.indexOf(`--${name}`); return index >= 0 ? args[index + 1] : fallback; };
const RUNS = Math.max(1, Number(option('runs', 3)) || 3);
const LABEL = option('label', 'run');
const ONLY = option('tasks', '');
const OUT = option('out', path.join(ROOT, 'docs', 'reports', 'live-agent-bench', `${LABEL}.json`));
const MODEL = option('model', '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── What a tool result says ────────────────────────────────────────────────
function toolText(content) {
  let value = content;
  try { value = JSON.parse(content); } catch { return String(content || ''); }
  const found = [];
  (function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (typeof node.text === 'string') found.push(node.text);
    if (typeof node.message === 'string') found.push(node.message);
    if (typeof node.reason === 'string') found.push(node.reason);
    for (const child of Object.values(node)) if (child && typeof child === 'object') walk(child);
  })(value);
  return found.join('\n') || String(content);
}
// The structured part of an inspection (or of an action that returned the new state).
function structured(text) {
  for (const marker of ['Données structurées : ', 'Données : ', 'Nouvel état : ']) {
    const index = text.lastIndexOf(marker);
    if (index < 0) continue;
    const raw = text.slice(index + marker.length);
    for (let end = raw.length; end > 0; end = raw.lastIndexOf('}', end - 1)) {
      try { return JSON.parse(raw.slice(0, end + 1)); } catch {}
      if (end <= 1) break;
    }
  }
  return null;
}

class Context {
  constructor() { this.ui = []; this.ocr = []; this.texts = []; }
  absorb(text) {
    this.texts.push(text);
    const data = structured(text);
    if (!data) return false;
    if (data.changes) { this.apply(data.changes); return true; }
    if (data.ui && Array.isArray(data.ui.elements)) this.ui = data.ui.elements;
    if (Array.isArray(data.ocr)) this.ocr = data.ocr;
    return true;
  }
  // A state sent as changes since the last one (same window and framing).
  apply(changes) {
    const key = (element) => [element.role, element.label, element.title].map((value) => (value == null ? '' : String(value))).join('|');
    const ui = changes.ui || {};
    for (const gone of ui.removed || []) { const index = this.ui.findIndex((element) => key(element) === key(gone)); if (index >= 0) this.ui.splice(index, 1); }
    for (const element of ui.changed || []) { const index = this.ui.findIndex((item) => key(item) === key(element)); if (index >= 0) this.ui[index] = element; else this.ui.push(element); }
    this.ui.push(...(ui.added || []));
    const ocr = changes.ocr || {};
    for (const gone of ocr.removed || []) { const index = this.ocr.findIndex((line) => line.text === gone); if (index >= 0) this.ocr.splice(index, 1); }
    this.ocr.push(...(ocr.added || []));
  }
  find(label, role) {
    const match = (value, pattern) => pattern == null || (pattern instanceof RegExp ? pattern.test(String(value || '')) : String(value || '') === pattern);
    return this.ui.find((element) => match(element.label, label) && match(element.role, role));
  }
  must(label, role) {
    const element = this.find(label, role);
    if (!element) throw new Error(`élément introuvable : ${label} (${role || 'tout rôle'})`);
    return element.center;
  }
  // The text field named after its label (the native engine reads the
  // accessible name the application gives the field), else the field to the
  // right of the label, on the same line (the .NET client of the PowerShell
  // engine only sees the label's text).
  fieldNear(label) {
    const named = this.find(label, 'Edit');
    if (named) return named.center;
    const tag = this.find(label, 'Text');
    if (!tag) throw new Error(`libellé introuvable : ${label}`);
    const [lx, ly] = tag.center;
    const fields = this.ui.filter((element) => element.role === 'Edit' && Math.abs(element.center[1] - ly) < 20 && element.center[0] > lx)
      .sort((a, b) => a.center[0] - b.center[0]);
    if (!fields.length) throw new Error(`champ introuvable près de ${label}`);
    return fields[0].center;
  }
  // A control, else the text read on screen (menus and list items are not
  // always in the accessibility tree).
  locate(label, pattern) { const element = this.find(label); if (element) return element.center; return this.ocrLine(pattern); }
  ocrLine(pattern) { const line = this.ocr.find((item) => pattern.test(String(item.text || ''))); if (!line) throw new Error(`texte introuvable : ${pattern}`); return line.center; }
}

// ── Windows this script opens ─────────────────────────────────────────────
function windowsOf(names) {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', `Get-Process ${names.join(',')} -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { "$($_.Id)\t$($_.MainWindowTitle)" }; exit 0`], { encoding: 'utf8', windowsHide: true });
  return out.split(/\r?\n/).filter(Boolean).map((line) => { const [id, title] = line.split('\t'); return { id: Number(id), title }; });
}
function kill(pid) { try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {} }
async function focus(title) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = await call({ action: 'activate_app', path: title });
    if (result.ok && result.activated !== false) return;
    await sleep(300);
  }
  throw new Error(`fenêtre « ${title} » impossible à mettre au premier plan`);
}

let appCount = 0;
async function launchApp(temp) {
  const title = `Zaalis Test App ${process.pid}-${++appCount}`;
  const stateFile = path.join(temp, `app-${appCount}.json`);
  const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'test-app.ps1'), '-Title', title, '-StateFile', stateFile], { stdio: 'ignore', windowsHide: false });
  for (let i = 0; i < 100 && !fs.existsSync(stateFile); i++) await sleep(100);
  if (!fs.existsSync(stateFile)) { kill(child.pid); throw new Error('application de test non démarrée'); }
  await focus(title);
  return { state: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')), cleanup: () => kill(child.pid) };
}

// ── The ten reference tasks ───────────────────────────────────────────────
// A step is a computer call. `check: true` marks the inspection that only
// verifies the previous gesture, `needsState: true` the one that reads the
// screen for the next step: the pilot skips both when the previous gesture's
// answer already holds the new state (lot 1), which a model would do too.
const inspect = (extra = {}) => ({ args: () => ({ action: 'inspect', ...extra }) });
const verify = { check: true, args: () => ({ action: 'inspect' }) };
const appTask = (name, prompt, steps, ok) => ({ name, prompt, kind: 'app', steps, ok });

const TASKS = [
  appTask('app_validate', 'Clique sur le bouton Valider.', [inspect(), { args: (c) => ({ action: 'click', x: c.must('Valider', 'Button')[0], y: c.must('Valider', 'Button')[1] }) }, verify],
    (s) => s.validated === true),
  appTask('app_add_name', 'Ajoute « Alice » à la liste.', [inspect(), { args: (c) => ({ action: 'click', x: c.fieldNear('Nom')[0], y: c.fieldNear('Nom')[1] }) }, { args: () => ({ action: 'type', text: 'Alice' }) },
    { args: (c) => ({ action: 'click', x: c.must('Ajouter', 'Button')[0], y: c.must('Ajouter', 'Button')[1] }) }, verify], (s) => s.items.includes('Alice')),
  appTask('app_options', 'Coche Option A et choisis le niveau Moyen.', [inspect(), { args: (c) => ({ action: 'click', x: c.must('Option A')[0], y: c.must('Option A')[1] }) }, verify,
    { args: (c) => ({ action: 'click', x: c.must('Moyen')[0], y: c.must('Moyen')[1] }) }, verify], (s) => s.optionA === true && s.level === 'Moyen'),
  appTask('app_scroll_select', 'Sélectionne « Élément 42 » dans la liste longue.', [inspect(),
    // Like a model: read the visible item numbers, scroll toward 42 (3 lines a notch), look again.
    { args: (c) => {
      const target = c.ocr.find((line) => /^.l.ment 42$/.test(String(line.text || '').trim()));
      if (target) return { action: 'click', x: target.center[0], y: target.center[1] };
      const seen = c.ocr.map((line) => /^.l.ment (\d+)$/.exec(String(line.text || '').trim())).filter(Boolean).map((m) => Number(m[1]));
      const list = c.ui.filter((e) => e.role === 'List').sort((a, b) => a.center[0] - b.center[0])[0];
      if (!seen.length || !list) throw new Error('liste illisible');
      const dy = Math.min(...seen) > 42 ? -Math.ceil((Math.min(...seen) - 42) / 3) : Math.ceil((42 - Math.max(...seen)) / 3) + 1;
      return { action: 'scroll', x: list.center[0], y: list.center[1], dy, repeatStep: true, thenLook: true };
    } },
    verify], (s) => s.selected === 'Élément 42'),
  appTask('app_shortcut', 'Appuie deux fois sur Ctrl+Maj+K.', [inspect(), { args: () => ({ action: 'key', key: 'k', modifiers: ['ctrl', 'shift'], repeat: 2 }) }, verify], (s) => s.counter === 2),
  appTask('app_menu', 'Utilise le menu Fichier > Exporter.', [inspect(), { args: (c) => { const [x, y] = c.locate('Fichier', /^Fichier$/); return { action: 'click', x, y }; } },
    { args: () => ({ action: 'inspect' }), needsState: true }, { args: (c) => ({ action: 'click', x: c.ocrLine(/Exporter/)[0], y: c.ocrLine(/Exporter/)[1] }) }, verify], (s) => s.exported === true),
  appTask('app_form_batch', 'Remplis le formulaire (courriel a@b.fr, ville Lyon) et soumets-le.', [inspect(),
    { args: (c) => ({ action: 'batch', actions: [{ action: 'click', x: c.fieldNear('Courriel')[0], y: c.fieldNear('Courriel')[1] }, { action: 'type', text: 'a@b.fr' }, { action: 'key', key: 'tab' }, { action: 'type', text: 'Lyon' }, { action: 'key', key: 'enter' }] }) },
    verify], (s) => s.submitted && s.email === 'a@b.fr' && s.city === 'Lyon'),
  appTask('app_drag', 'Glisse la pièce dans la zone de dépôt.', [inspect(), { args: (c) => ({ action: 'drag', x: c.must('Pièce')[0], y: c.must('Pièce')[1], to_x: c.must('Zone de dépôt')[0], to_y: c.must('Zone de dépôt')[1] }) }, verify],
    (s) => s.dragged >= 1),
  // The click opens a modal dialog: the batch must accept that change of
  // window (it follows a click) and type into the dialog.
  appTask('app_dialog_batch', 'Ouvre la boîte, saisis le code 777 et valide.', [inspect(),
    { args: (c) => ({ action: 'batch', actions: [{ action: 'click', x: c.must('Ouvrir la boîte')[0], y: c.must('Ouvrir la boîte')[1] }, { action: 'wait', seconds: 0.4 }, { action: 'type', text: '777' }, { action: 'key', key: 'enter' }] }) },
    verify], (s) => s.code === '777'),
  {
    name: 'calc_multiply', kind: 'calc', prompt: 'Calcule 12 × 34 avec la Calculatrice.',
    steps: [inspect(), { args: () => ({ action: 'type', text: '12*34=' }) }, { ...verify, needsState: true }],
  },
].filter((task) => !ONLY || ONLY.split(',').includes(task.name));

// ── The scripted pilot, served as an OpenAI-compatible model ──────────────
let pilot = null;
function nextCall(body) {
  const messages = body.messages || [];
  const last = messages[messages.length - 1];
  if (last && last.role === 'tool') {
    const text = toolText(last.content);
    const fresh = pilot.context.absorb(text);
    pilot.lastFresh = fresh;
    pilot.lastText = text;
    if (process.env.BENCH_DEBUG) console.log('  ←', text.slice(0, 400).replace(/\s+/g, ' '));
    if (process.env.BENCH_DEBUG === 'ocr') console.log('  ocr:', pilot.context.ocr.map((line) => line.text).join(' | '));
  }
  const steps = pilot.task.steps;
  if (pilot.lookFirst) {
    pilot.lookFirst = false;
    // A gesture that returned the new state needs no separate look.
    if (!pilot.lastFresh || !last || last.role !== 'tool') return { name: 'computer', arguments: JSON.stringify({ action: 'inspect' }) };
  }
  while (pilot.step < steps.length) {
    const step = steps[pilot.step];
    // The check after a gesture is skipped when the gesture already
    // returned the new state.
    // A look (a check, or the state the next step reads) is skipped when the
    // previous gesture already returned the new state, as a model would.
    if ((step.check || step.needsState) && pilot.lastFresh && pilot.step > 0) { pilot.step++; pilot.skipped++; continue; }
    let args;
    try { args = step.args(pilot.context); } catch (error) { pilot.failure = `${error.message} (dernier résultat : ${String(pilot.lastText || '').slice(0, 200)})`; return null; }
    if (process.env.BENCH_DEBUG) console.log('  →', JSON.stringify(args));
    if (args.repeatStep) {
      delete args.repeatStep; delete args.thenLook;
      if (++pilot.repeats > 4) { pilot.failure = 'élément jamais atteint'; return null; }
      // Look again before the same step decides once more.
      pilot.lookFirst = true;
    } else pilot.step++;
    return { name: 'computer', arguments: JSON.stringify(args) };
  }
  return null;
}

const provider = http.createServer(async (req, res) => {
  if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: [{ id: 'pilot' }] })); }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  pilot.requests++;
  const tool = nextCall(body);
  res.setHeader('content-type', 'text/event-stream');
  const delta = tool ? { tool_calls: [{ index: 0, id: `call_${pilot.requests}`, type: 'function', function: tool }] } : { content: pilot.failure ? `Échec : ${pilot.failure}` : 'Terminé.' };
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] })}\n\n`);
  res.end('data: [DONE]\n\n');
});

// ── Setup and checks of the non-test-app tasks ────────────────────────────
async function setup(task, temp) {
  if (task.kind === 'app') { const app = await launchApp(temp); return { verify: () => task.ok(app.state()), cleanup: app.cleanup }; }
  if (task.kind === 'calc') {
    // Calculator is a Store app: its window belongs to ApplicationFrameHost,
    // so the CalculatorApp process (even suspended, without a window) is what
    // says whether one is already open.
    const running = () => execFileSync('powershell.exe', ['-NoProfile', '-Command', '@(Get-Process CalculatorApp,Calculator -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) -join \',\'; exit 0'], { encoding: 'utf8', windowsHide: true }).trim().split(',').filter(Boolean).map(Number);
    if (running().length) return { skip: 'la Calculatrice est déjà ouverte (celle de l’utilisateur ?)' };
    spawn('calc.exe', [], { stdio: 'ignore', detached: true }).unref();
    let ours = [];
    for (let i = 0; i < 50 && !ours.length; i++) { await sleep(200); ours = running(); }
    const cleanup = () => { for (const pid of new Set([...ours, ...running()])) kill(pid); };
    if (!ours.length) { cleanup(); return { skip: 'Calculatrice introuvable' }; }
    await sleep(1200);
    try { await focus('Calculatrice'); } catch (error) { cleanup(); throw error; }
    return { verify: () => pilot.context.ui.some((element) => /\b408\b/.test(String(element.label || '')) && /Affichage|Display/i.test(String(element.label || ''))), cleanup };
  }
  throw new Error(`tâche inconnue ${task.kind}`);
}

function freshestAgentd() {
  const exe = 'zaalis-agentd.exe';
  return ['debug', 'release'].map((profile) => path.join(ROOT, 'rust', 'target', profile, exe)).filter((file) => fs.existsSync(file))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

const median = (values) => { const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b); return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null; };

async function main() {
  if (process.platform !== 'win32') throw new Error('Windows uniquement');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-bench-'));
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const port = 36000 + Math.floor(Math.random() * 1000);
  const server = spawn(process.execPath, ['src/app/server.js'], { cwd: ROOT, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, ZAALIS_PORT: String(port), ZAALIS_DATA_DIR: path.join(temp, 'data'), ZAALIS_RUST_CORE: 'on', ZAALIS_AGENTD_PATH: freshestAgentd() } });
  const base = `http://127.0.0.1:${port}`;
  const results = [];
  try {
    for (let i = 0; i < 200; i++) { try { if ((await fetch(base)).ok) break; } catch {} await sleep(50); }
    const registration = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'bench@zaalis.local', password: 'password123' }) });
    const headers = { cookie: registration.headers.get('set-cookie').split(';')[0], 'content-type': 'application/json' };
    await fetch(base + '/api/compat/keys', { method: 'PUT', headers, body: JSON.stringify({ keys: { custom: 'sk-bench-0123456789abcdef' }, baseUrls: { custom: `http://127.0.0.1:${provider.address().port}/v1` } }) });
    for (const task of TASKS) {
      for (let run = 0; run < RUNS; run++) {
        const prepared = await setup(task, temp).catch((error) => ({ skip: error.message }));
        if (prepared.skip) { results.push({ task: task.name, run, skipped: prepared.skip }); console.log(`${task.name} #${run + 1} : ignorée (${prepared.skip})`); break; }
        pilot = { task, step: 0, requests: 0, skipped: 0, repeats: 0, context: new Context(), failure: null, lastFresh: false };
        const started = Date.now();
        let body = {};
        try {
          const response = await fetch(base + '/api/agent-chat', { method: 'POST', headers, body: JSON.stringify({ model: 'compat:custom', submodel: MODEL || 'pilot', permissionMode: 'auto', computerControl: true, message: task.prompt }) });
          body = await response.json();
        } catch (error) { pilot.failure = error.message; }
        const wall = Date.now() - started;
        await sleep(400);
        let ok = false;
        try { ok = !pilot.failure && !body.error && !!prepared.verify(); } catch (error) { pilot.failure = pilot.failure || error.message; }
        const automation = await (await fetch(base + '/api/automation/status', { headers })).json().catch(() => ({}));
        const timings = body.timings || [];
        results.push({ task: task.name, run, ok, wallMs: wall, modelRounds: pilot.requests, checksSkipped: pilot.skipped,
          modelMs: timings.reduce((sum, item) => sum + (item.modelMs || 0), 0), toolsMs: timings.reduce((sum, item) => sum + (item.toolsMs || 0), 0),
          actions: (automation.timings || []).map((item) => ({ action: item.action, ms: item.ms, imageBytes: item.imageBytes })),
          imageBytes: (automation.timings || []).reduce((sum, item) => sum + (item.imageBytes || 0), 0),
          failure: pilot.failure || body.error || (ok ? null : 'résultat non vérifié') });
        const last = results[results.length - 1];
        console.log(`${task.name} #${run + 1} : ${ok ? 'OK' : 'ÉCHEC'} ${wall} ms, ${pilot.requests} tours${last.failure ? ` — ${last.failure}` : ''}`);
        try { prepared.cleanup(); } catch {}
        await sleep(300);
      }
    }
  } finally {
    server.kill();
    provider.close();
  }
  const summary = TASKS.map((task) => {
    const rows = results.filter((row) => row.task === task.name && !row.skipped);
    const skipped = results.find((row) => row.task === task.name && row.skipped);
    return { task: task.name, runs: rows.length, success: rows.filter((row) => row.ok).length, medianWallMs: median(rows.map((row) => row.wallMs)), medianRounds: median(rows.map((row) => row.modelRounds)),
      medianToolsMs: median(rows.map((row) => row.toolsMs)), medianImageKB: median(rows.map((row) => Math.round(row.imageBytes / 1024))), skipped: skipped ? skipped.skipped : undefined };
  });
  const all = results.filter((row) => !row.skipped);
  const report = { label: LABEL, date: new Date().toISOString(), runs: RUNS, pilot: 'scripté (sans modèle)', successRate: all.length ? all.filter((row) => row.ok).length / all.length : null, summary, results };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log('\n| tâche | réussite | temps médian | tours de modèle | temps outils | images |\n|---|---|---|---|---|---|');
  for (const row of summary) console.log(`| ${row.task} | ${row.skipped ? `ignorée : ${row.skipped}` : `${row.success}/${row.runs}`} | ${row.medianWallMs ?? '—'} ms | ${row.medianRounds ?? '—'} | ${row.medianToolsMs ?? '—'} ms | ${row.medianImageKB ?? '—'} Ko |`);
  console.log(`\nTaux de réussite : ${report.successRate == null ? '—' : Math.round(report.successRate * 100)} % — rapport : ${path.relative(ROOT, OUT)}`);
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
}

main().catch((error) => { console.error(error); process.exitCode = 1; try { provider.close(); } catch {} });
