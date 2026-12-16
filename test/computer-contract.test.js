'use strict';

// Contract of the Windows desktop bridge (lot 3): the native engine
// (zaalis-computerd) and the PowerShell bridge answer every action with the
// same fields and the same effect on a real window. They click and type, so
// they only run when asked (ZAALIS_DESKTOP_TESTS=1), and only on the test
// application windows they open themselves (scripts/live-agent/test-app.ps1).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { call } = require('../src/runtime/windows-computer');
const computerd = require('../src/runtime/windows-computerd');
const { SENSITIVE_TARGET } = require('../src/runtime/automation-manager');

const enabled = process.platform === 'win32' && process.env.ZAALIS_DESKTOP_TESTS === '1';
const skip = !enabled && 'set ZAALIS_DESKTOP_TESTS=1 on Windows (opens and drives test windows)';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ENGINES = ['powershell', 'native'];

async function launch(title, x = 160) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-contract-'));
  const stateFile = path.join(temp, 'state.json');
  const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'scripts', 'live-agent', 'test-app.ps1'), '-Title', title, '-StateFile', stateFile, '-X', String(x)], { stdio: 'ignore' });
  for (let i = 0; i < 100 && !fs.existsSync(stateFile); i++) await sleep(100);
  assert.ok(fs.existsSync(stateFile), `${title} started`);
  return {
    state: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')),
    close: () => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} try { fs.rmSync(temp, { recursive: true, force: true }); } catch {} },
  };
}

// The fields of a response and their types (the first item of an array
// stands for all of them).
function shape(value) {
  if (Array.isArray(value)) return value.length ? [shape(value[0])] : [];
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, shape(value[key])]));
  return typeof value;
}

// One engine, one fresh window: the same script for both.
async function drive(engine, t) {
  const title = `Zaalis Contract ${engine} ${process.pid}`;
  const app = await launch(title);
  t.after(() => app.close());
  const act = (action) => call(action, {}, { engine });
  const out = {};
  assert.equal((await act({ action: 'activate_app', path: title })).ok, true);
  await sleep(300);
  out.status = await act({ action: 'status' });
  out.move = await act({ action: 'move', x: 300, y: 300 });
  out.cursor = await act({ action: 'cursor_position' });
  out.inspect = await act({ action: 'inspect', max_dimension: 1600 });
  assert.equal(out.inspect.ok, true, JSON.stringify(out.inspect).slice(0, 400));
  // Targets are located once with the native engine's tree, which names
  // every control (the .NET client of the PowerShell bridge reads WinForms
  // labels by their text and misses the masked field); the gestures then go
  // through the engine under test.
  const map = await call({ action: 'inspect', include_ocr: false, include_image: false, max_dimension: 1600 }, {}, { engine: 'native' });
  const scale = map.capture.width / map.image_width;
  const at = (label, role) => {
    const element = map.ui.elements.find((item) => item.label === label && (!role || item.role === role));
    assert.ok(element, `${engine}: ${label} in the UI tree`);
    return { x: Math.round(map.capture.x + element.center[0] * scale), y: Math.round(map.capture.y + element.center[1] * scale) };
  };
  const press = (label, extra = {}) => act({ action: 'click', ...at(label), ...extra });
  out.observe = await act({ action: 'observe', include_image: false });
  out.click = await press('Valider');
  await press('Nom');
  out.type = await act({ action: 'type', text: 'Zoé ✓' });
  out.addClick = await press('Ajouter');
  out.unknownKey = await act({ action: 'key', key: 'pasunetouche' });
  out.chord = await act({ action: 'key', key: 'k', modifiers: ['ctrl', 'shift'] });
  await act({ action: 'click', ...at('Secret', 'Edit') });
  out.passwordType = await act({ action: 'type', text: 'abc' });
  out.passwordKey = await act({ action: 'key', key: 'a' });
  out.guarded = await press('Supprimer', { guard: SENSITIVE_TARGET });
  out.unguarded = await press('Supprimer');
  out.hold = await act({ action: 'hold_key', key: 'shift', seconds: 0.3 });
  out.release = await act({ action: 'release_inputs', keys: ['shift', 'ctrl'], buttons: ['left'] });
  // The long list: the leftmost list (its accessible name does not always
  // reach UI Automation).
  const longList = map.ui.elements.filter((item) => item.role === 'List').sort((p, q) => p.frame[0] - q.frame[0])[0];
  assert.ok(longList, `${engine}: a list in the UI tree`);
  out.scroll = await act({ action: 'scroll', x: Math.round(map.capture.x + longList.center[0] * scale), y: Math.round(map.capture.y + longList.center[1] * scale), dy: 3 });
  const piece = at('Pièce'), zone = at('Zone de dépôt');
  out.drag = await act({ action: 'drag', x: piece.x, y: piece.y, to_x: zone.x, to_y: zone.y });
  const where = at('Valider');
  out.mouseDown = await act({ action: 'mouse_down', x: where.x, y: where.y });
  out.mouseUp = await act({ action: 'mouse_up', x: where.x, y: where.y });
  out.batch = await act({ action: 'batch', expect_window: out.inspect.foreground.hwnd, after: { action: 'inspect', include_ocr: false, max_ms: 1500 }, actions: [
    { action: 'click', ...at('Courriel') }, { action: 'type', text: 'a@b.c' }, { action: 'click', ...at('Ville') }, { action: 'type', text: 'Lyon' },
    { action: 'wait', seconds: 0.1 }, { action: 'click', ...at('Soumettre le formulaire') },
  ] });
  out.clickAfter = await act({ action: 'click', ...at('Valider'), after: { action: 'inspect', include_ocr: false, max_ms: 1500 } });
  out.state = app.state();
  return out;
}

test('contrat du pont Windows : les deux moteurs répondent pareil et agissent pareil', { skip: skip || (!computerd.available() && 'zaalis-computerd is not built'), timeout: 240000 }, async (t) => {
  const results = {};
  for (const engine of ENGINES) results[engine] = await drive(engine, t);
  for (const engine of ENGINES) {
    const r = results[engine];
    const label = (what) => `${engine}: ${what}`;
    assert.deepEqual(r.status, { ok: true, accessibility: true, screenRecording: true }, label('status'));
    assert.deepEqual(r.move, { ok: true }, label('move'));
    assert.deepEqual([r.cursor.ok, r.cursor.x, r.cursor.y], [true, 300, 300], label('cursor_position after move'));
    assert.equal(r.inspect.mime, 'image/png');
    assert.ok(Buffer.from(r.inspect.image, 'base64').subarray(1, 4).toString() === 'PNG', label('the image is a PNG'));
    assert.equal(r.inspect.signature.length, 64 * 36 * 2, label('signature'));
    assert.equal(r.inspect.application, r.inspect.foreground.title);
    assert.ok(r.inspect.ocr.some((line) => /Valider/.test(line.text)), label('OCR reads Valider'));
    assert.ok(r.inspect.ui.elements.some((element) => element.role === 'Button' && element.label === 'Valider'), label('UIA finds the Valider button'));
    assert.ok(Array.isArray(r.inspect.open_windows) && r.inspect.open_windows.length > 0, label('open windows'));
    assert.equal(r.observe.target, 'display');
    assert.equal(r.observe.image, undefined, label('include_image false'));
    assert.deepEqual(r.click, { ok: true }, label('click'));
    assert.deepEqual(r.type, { ok: true, typed: 5 }, label('type counts UTF-16 units'));
    assert.match(r.unknownKey.error, /^unknown-key: pasunetouche$/, label('unknown key'));
    assert.deepEqual(r.chord, { ok: true }, label('chord'));
    assert.deepEqual(r.passwordType, { ok: false, error: 'password-field' }, label('never types into a password field'));
    assert.deepEqual(r.passwordKey, { ok: false, error: 'password-field' }, label('nor a character key'));
    assert.deepEqual(r.guarded, { ok: false, error: 'sensitive-target', target: 'Supprimer' }, label('sensitive target refused'));
    assert.deepEqual(r.unguarded, { ok: true }, label('the same click without guard'));
    assert.deepEqual(r.hold, { ok: true, held_ms: 300 }, label('hold_key'));
    assert.deepEqual(r.release, { ok: true, released: [] }, label('release_inputs: nothing left down'));
    assert.deepEqual(r.scroll, { ok: true }, label('scroll'));
    assert.deepEqual(r.drag, { ok: true }, label('drag'));
    assert.deepEqual([r.mouseDown, r.mouseUp], [{ ok: true }, { ok: true }], label('mouse_down/up'));
    assert.equal(r.batch.ok, true, label(JSON.stringify(r.batch).slice(0, 300)));
    assert.equal(r.batch.steps.length, 6);
    assert.ok(r.batch.after && typeof r.batch.after.settled_ms === 'number' && typeof r.batch.after.stable === 'boolean', label('batch after'));
    assert.ok(r.clickAfter.after.ui.elements.length > 0, label('click after carries the new state'));
    // The window itself: same effect on both.
    const state = r.state;
    assert.equal(state.validated, true, label('validated'));
    assert.deepEqual(state.items, ['Zoé ✓'], label('typed text reached the field'));
    assert.equal(state.counter, 1, label('Ctrl+Shift+K'));
    assert.equal(state.secret, '', label('nothing typed into the secret field'));
    assert.equal(state.deleted, 1, label('only the unguarded click deleted'));
    assert.equal(state.dragged, 1, label('drag dropped'));
    assert.deepEqual([state.email, state.city, state.submitted], ['a@b.c', 'Lyon', true], label('batch filled the form'));
  }
  // Same fields, same types, action by action.
  for (const key of ['status', 'move', 'cursor', 'click', 'type', 'unknownKey', 'chord', 'passwordType', 'guarded', 'hold', 'release', 'drag', 'scroll']) {
    assert.deepEqual(shape(results.native[key]), shape(results.powershell[key]), `same shape: ${key}`);
  }
  const inspectShape = (r) => { const s = shape(r); delete s.ocrError; delete s.uiError; return s; };
  assert.deepEqual(inspectShape(results.native.inspect), inspectShape(results.powershell.inspect), 'same shape: inspect');
  assert.deepEqual(shape(results.native.batch), shape(results.powershell.batch), 'same shape: batch');
  // The same screen seen the same way.
  const [n, p] = [results.native.inspect, results.powershell.inspect];
  assert.deepEqual(n.displays, p.displays, 'same displays');
  assert.deepEqual([n.capture.width, n.capture.height, n.image_width, n.image_height], [p.capture.width, p.capture.height, p.image_width, p.image_height], 'same framing');
  // Every control the PowerShell bridge sees, the native engine sees at the
  // same place (it sees more, and its roles come from the modern client: a
  // WinForms check box is a CheckBox there, a Button through .NET).
  const controls = (r) => r.ui.elements.filter((element) => ['Button', 'Edit', 'CheckBox', 'RadioButton', 'List'].includes(element.role));
  for (const control of controls(p)) {
    assert.ok(n.ui.elements.some((other) => other.frame.every((v, i) => Math.abs(v - control.frame[i]) <= 2)), `native sees ${control.role} ${control.label} at ${control.frame}`);
  }
  assert.ok(n.ui.elements.some((element) => element.label === 'Secret' && element.role === 'Edit' && element.password === true), 'native: the masked field is marked password');
});

test('un lot s’arrête si une autre fenêtre est au premier plan, sur les deux moteurs', { skip: skip || (!computerd.available() && 'zaalis-computerd is not built'), timeout: 120000 }, async (t) => {
  const first = await launch(`Zaalis Contract A ${process.pid}`, 80);
  const second = await launch(`Zaalis Contract B ${process.pid}`, 760);
  t.after(() => { first.close(); second.close(); });
  for (const engine of ENGINES) {
    assert.equal((await call({ action: 'activate_app', path: `Zaalis Contract A ${process.pid}` }, {}, { engine })).ok, true);
    const look = await call({ action: 'inspect', include_ocr: false, include_image: false }, {}, { engine });
    assert.equal((await call({ action: 'activate_app', path: `Zaalis Contract B ${process.pid}` }, {}, { engine })).ok, true);
    await sleep(300);
    const result = await call({ action: 'batch', expect_window: look.foreground.hwnd, actions: [{ action: 'type', text: 'x' }] }, {}, { engine });
    assert.equal(result.ok, false, engine);
    assert.equal(result.steps[0].error, 'foreground-changed', engine);
  }
  assert.deepEqual([first.state().name, second.state().name], ['', '']);
});

test('moteur natif : cursor_position < 20 ms, inspect complet < 400 ms', { skip: skip || (!computerd.available() && 'zaalis-computerd is not built'), timeout: 120000 }, async (t) => {
  const title = `Zaalis Contract Speed ${process.pid}`;
  const app = await launch(title);
  t.after(() => app.close());
  const act = (action) => call(action, {}, { engine: 'native' });
  assert.equal((await act({ action: 'activate_app', path: title })).ok, true);
  await act({ action: 'cursor_position' });
  await act({ action: 'inspect' });
  const time = async (action, runs) => {
    const ms = [];
    for (let i = 0; i < runs; i++) { const started = process.hrtime.bigint(); const r = await act(action); ms.push(Number(process.hrtime.bigint() - started) / 1e6); assert.equal(r.ok, true); }
    return ms.sort((a, b) => a - b)[Math.floor(ms.length / 2)];
  };
  const cursor = await time({ action: 'cursor_position' }, 20);
  const inspect = await time({ action: 'inspect' }, 7);
  t.diagnostic(`cursor_position median ${cursor.toFixed(1)} ms, inspect median ${inspect.toFixed(0)} ms`);
  assert.ok(cursor < 20, `cursor_position ${cursor} ms`);
  assert.ok(inspect < 400, `inspect ${inspect} ms`);
});
