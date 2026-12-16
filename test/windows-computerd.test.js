'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { Computerd, supports, READ_ONLY, NATIVE_ACTIONS } = require('../src/runtime/windows-computerd');

const fake = () => new Computerd({ executable: process.execPath, args: [path.join(__dirname, 'fixtures', 'fake-computerd.js')] });

test('computerd : une requête reçoit la réponse qui porte son numéro', async () => {
  const engine = fake();
  try {
    const [a, b] = await Promise.all([
      engine.request({ action: 'cursor_position' }, { timeout: 5000 }),
      engine.request({ action: 'status' }, { timeout: 5000 }),
    ]);
    assert.deepEqual(a, { ok: true, echo: { action: 'cursor_position' } });
    assert.deepEqual(b, { ok: true, echo: { action: 'status' } });
  } finally { engine.stop(); }
});

test('computerd : un arrêt coupe l’action en cours et prévient le moteur', async () => {
  const engine = fake();
  try {
    const controller = new AbortController();
    const pending = engine.request({ action: 'hang' }, { signal: controller.signal, timeout: 5000 });
    setTimeout(() => controller.abort(), 50);
    const started = Date.now();
    assert.deepEqual(await pending, { ok: false, error: 'stopped' });
    assert.ok(Date.now() - started < 1000);
    // The engine is still there and answers the next request.
    assert.equal((await engine.request({ action: 'status' }, { timeout: 5000 })).ok, true);
    // Already stopped: nothing is sent.
    assert.deepEqual(await engine.request({ action: 'status' }, { signal: AbortSignal.abort(), timeout: 5000 }), { ok: false, error: 'stopped' });
  } finally { engine.stop(); }
});

test('computerd : un délai dépassé est une erreur qui demande de regarder à nouveau', async () => {
  const engine = fake();
  try {
    const result = await engine.request({ action: 'hang' }, { timeout: 200 });
    assert.equal(result.ok, false);
    assert.match(result.error, /^timeout: .*inspect again/);
  } finally { engine.stop(); }
});

test('computerd : un plantage répond aux requêtes en cours, le moteur redémarre, puis se met en retrait', async () => {
  const engine = fake();
  try {
    const waiting = engine.request({ action: 'hang' }, { timeout: 5000 });
    const crashed = await engine.request({ action: 'crash' }, { timeout: 5000 });
    assert.deepEqual(crashed, { ok: false, error: 'computerd-exited', crashed: true });
    assert.deepEqual(await waiting, { ok: false, error: 'computerd-exited', crashed: true });
    assert.equal(engine.healthy(), true, 'one crash: still trusted');
    // Restarted on the next request.
    assert.equal((await engine.request({ action: 'status' }, { timeout: 5000 })).ok, true);
    await engine.request({ action: 'crash' }, { timeout: 5000 });
    await engine.request({ action: 'crash' }, { timeout: 5000 });
    assert.equal(engine.healthy(), false, 'three crashes in a minute: PowerShell takes over');
  } finally { engine.stop(); }
});

test('computerd : seules les actions natives y vont, et un lot seulement s’il l’est entièrement', () => {
  assert.equal(supports({ action: 'click' }), true);
  assert.equal(supports({ action: 'activate_app' }), false);
  assert.equal(supports({ action: 'clipboard_read' }), false);
  assert.equal(supports({ action: 'batch', actions: [{ action: 'click' }, { action: 'type' }] }), true);
  assert.equal(supports({ action: 'batch', actions: [{ action: 'activate_app' }, { action: 'type' }] }), false);
  assert.equal(supports({ action: 'batch', actions: [{ action: 'batch', actions: [] }] }), false);
  for (const action of READ_ONLY) assert.ok(NATIVE_ACTIONS.has(action));
  for (const gesture of ['click', 'type', 'key', 'drag', 'batch']) assert.equal(READ_ONLY.has(gesture), false);
});
