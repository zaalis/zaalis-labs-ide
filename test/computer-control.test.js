'use strict';
// The PC control as the agents use it: one gesture at a time, a stop that
// cuts what is under way, and nothing left pressed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { AutomationManager } = require('../src/runtime/automation-manager');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const GRANTED = { ok: true, accessibility: true, screenRecording: true };
// A desktop that takes `slow` ms per gesture and obeys the stop signal.
function desk({ slow = 0, answer = {} } = {}) {
  const log = [];
  let now = 0, most = 0;
  const manager = new AutomationManager({ actionHandler: async (action, { signal } = {}) => {
    log.push(action.action);
    if (answer[action.action]) return answer[action.action](action);
    if (action.action === 'status') return GRANTED;
    if (['overlay_start', 'overlay_stop', 'release'].includes(action.action)) return { ok: true };
    now++; most = Math.max(most, now);
    await new Promise((resolve) => { const timer = setTimeout(resolve, slow); signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }); });
    now--;
    if (signal?.aborted) return { ok: false, error: 'stopped', interrupted: true };
    if (action.action === 'observe') return { ok: true, target: 'display', image: 'AA', capture: { x: -100, y: 0, width: 3200, height: 1800 }, image_width: 1600, image_height: 900 };
    return { ok: true, sent: action };
  } });
  return { manager, log, most: () => most };
}
const begin = (manager, more = {}) => manager.start({ userId: 'u', permissionMode: 'auto', ...more });

test('gestures asked together run one after the other, in order', async () => {
  const { manager, log, most } = desk({ slow: 15 }), session = await begin(manager);
  await Promise.all(['a', 'b', 'c'].map((key) => manager.execute(session, { action: 'key', key })).concat(manager.execute(session, { action: 'click', x: 1, y: 1 })));
  assert.equal(most(), 1); assert.deepEqual(log.slice(2), ['key', 'key', 'key', 'click']);
  await manager.complete(session); assert.equal(log.at(-1), 'overlay_stop'); assert.ok(!log.includes('release'), 'nothing was held');
});

test('the stop button cuts the gesture, frees the mouse, drops what waited and stops the agent', async () => {
  let told = 0;
  const { manager, log } = desk({ slow: 20000 }), session = await begin(manager, { onStop: () => { told++; } });
  const running = manager.execute(session, { action: 'hold_key', key: 'w', seconds: 10 }), waiting = manager.execute(session, { action: 'type', text: 'x' });
  await wait(20);
  const from = Date.now(); await manager.stop();
  assert.ok(Date.now() - from < 1000);
  for (const result of await Promise.all([running, waiting])) { assert.equal(result.blocked, true); assert.match(result.text, /arrêtée/); }
  assert.deepEqual(log.slice(2), ['hold_key', 'release', 'overlay_stop']);
  assert.equal(told, 1); await manager.stop(session); await manager.complete(session); assert.equal(told, 1);
  assert.equal((await manager.execute(session, { action: 'click', x: 1, y: 1 })).blocked, true);
  // A pause of the agent is cut too, and another task can start.
  const next = await begin(manager), pause = manager.execute(next, { action: 'wait', seconds: 10 });
  await wait(10); await manager.stop(); assert.equal((await pause).blocked, true);
});

test('a button left down or a gesture that timed out is released', async () => {
  const { manager, log } = desk({ answer: { type: () => ({ ok: false, error: 'timeout: x', interrupted: true }) } });
  let session = await begin(manager);
  await manager.execute(session, { action: 'batch', actions: [{ action: 'mouse_down', x: 1, y: 1 }] });
  // The pretend desk answers without steps here: the plain call is what counts.
  await manager.execute(session, { action: 'mouse_down', x: 1, y: 1 }); await manager.complete(session);
  assert.deepEqual(log.slice(-2), ['release', 'overlay_stop']);
  session = await begin(manager);
  assert.match((await manager.execute(session, { action: 'type', text: 'x' })).text, /relâchées/); assert.equal(log.at(-1), 'release');
  await manager.execute(session, { action: 'mouse_down', x: 1, y: 1 }); await manager.execute(session, { action: 'mouse_up', x: 1, y: 1 });
  const before = log.filter((name) => name === 'release').length; await manager.complete(session);
  assert.equal(log.filter((name) => name === 'release').length, before);
});

test('two tasks never drive the PC together, and a failed start leaves it free', async () => {
  let fails = true;
  const { manager } = desk({ answer: { status: async () => { await wait(10); return GRANTED; }, overlay_start: () => (fails ? { ok: false, error: 'pas d’écran' } : { ok: true }) } });
  await assert.rejects(begin(manager), /bouton d’arrêt/); fails = false;
  const [first, second] = await Promise.allSettled([begin(manager), begin(manager)]);
  assert.equal(first.status, 'fulfilled'); assert.match(second.reason.message, /déjà active/);
  await manager.complete(first.value); await manager.complete(await begin(manager));
});

test('coordinates follow the last image, and a point outside it does nothing', async () => {
  const sent = [], { manager } = desk({ answer: { click: (action) => { sent.push([action.x, action.y]); return { ok: true }; }, batch: () => { throw new Error('never'); } } });
  const session = await begin(manager); await manager.execute(session, { action: 'observe' });
  await manager.execute(session, { action: 'click', x: 800, y: 450 }); assert.deepEqual(sent, [[1500, 900]]);
  for (const action of [{ action: 'click', x: 1700, y: 10 }, { action: 'drag', x: 1, y: 1, to_x: 5, to_y: 901 }, { action: 'batch', actions: [{ action: 'move', x: 1, y: 1 }, { action: 'click', x: 1, y: 5000 }] }]) {
    const result = await manager.execute(session, action); assert.equal(result.blocked, true); assert.match(result.text, /hors de la dernière image \(1600×900/);
  }
  assert.equal(sent.length, 1);
});

test('what Windows refuses is explained to the model', async () => {
  let error = ''; const { manager } = desk({ answer: { click: () => ({ ok: false, error }) } }), session = await begin(manager);
  for (const [code, words] of [['desktop-locked', /verrouillée/], ['elevated-window', /administrateur/], ['stop-button', /Arrêter le travail/]]) { error = code; assert.match((await manager.execute(session, { action: 'click', x: 1, y: 1 })).text, words); }
});

// The Linux bridge on a real X server, when there is one to start.
const found = (name) => spawnSync('sh', ['-lc', `command -v ${name}`]).status === 0;
test('Linux: a stop cuts a drag, a held key and a batch for real', { skip: process.platform !== 'linux' || !found('Xvfb') || !found('xdotool') ? 'needs Xvfb and xdotool' : false }, async (t) => {
  const display = `:${90 + process.pid % 400}`, server = spawn('Xvfb', [display, '-screen', '0', '800x600x24', '-noreset'], { stdio: 'ignore' }), before = process.env.DISPLAY;
  t.after(() => { server.kill(); if (before === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = before; });
  process.env.DISPLAY = display;
  const act = require('../src/runtime/linux-computer-control').createLinuxComputerAction({ port: 1, secret: 'x' });
  let place; for (let i = 0; i < 50 && !place?.ok; i++) { await wait(100); place = await act({ action: 'cursor_position' }); }
  assert.equal(place.ok, true, place.error);
  assert.deepEqual(await act({ action: 'move', x: 40, y: 50 }), { ok: true }); place = await act({ action: 'cursor_position' }); assert.deepEqual([place.x, place.y], [40, 50]);
  await act({ action: 'drag', x: 10, y: 10, to_x: 300, to_y: 200, duration: 0.1 }); place = await act({ action: 'cursor_position' }); assert.deepEqual([place.x, place.y], [300, 200]);
  for (const action of [{ action: 'hold_key', key: 'left', seconds: 10 }, { action: 'batch', actions: [{ action: 'wait', seconds: 10 }, { action: 'move', x: 1, y: 1 }] }, { action: 'drag', x: 10, y: 10, to_x: 300, to_y: 200, duration: 3 }]) {
    const halt = new AbortController(), from = Date.now(); setTimeout(() => halt.abort(), 150);
    await act(action, { signal: halt.signal }); assert.ok(Date.now() - from < 1500, `${action.action} ${Date.now() - from} ms`);
  }
  assert.equal((await act({ action: 'release' })).ok, true);
});
