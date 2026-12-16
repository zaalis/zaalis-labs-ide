'use strict';

// Real-desktop checks of the Windows bridge. They click and type, so they
// only run when asked (ZAALIS_DESKTOP_TESTS=1), and only on the test
// application windows they open themselves (scripts/live-agent/test-app.ps1).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { call } = require('../src/runtime/windows-computer');
const { AutomationManager } = require('../src/runtime/automation-manager');

const enabled = process.platform === 'win32' && process.env.ZAALIS_DESKTOP_TESTS === '1';
const skip = !enabled && 'set ZAALIS_DESKTOP_TESTS=1 on Windows (opens and drives test windows)';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function launch(temp, title, x) {
  const stateFile = path.join(temp, `${title.replace(/\W+/g, '-')}.json`);
  const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'scripts', 'live-agent', 'test-app.ps1'), '-Title', title, '-StateFile', stateFile, '-X', String(x)], { stdio: 'ignore' });
  for (let i = 0; i < 100 && !fs.existsSync(stateFile); i++) await sleep(100);
  assert.ok(fs.existsSync(stateFile), `${title} started`);
  return { state: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')), close: () => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} } };
}

test('a batch stops when another window comes to the front unasked, and accepts a dialog it opened', { skip, timeout: 120000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-desktop-test-'));
  const tag = `${process.pid}`;
  const first = await launch(temp, `Zaalis Test A ${tag}`, 80);
  const second = await launch(temp, `Zaalis Test B ${tag}`, 760);
  const manager = new AutomationManager({ actionHandler: (body, options) => call(body, {}, options) });
  try {
    assert.equal((await call({ action: 'activate_app', path: `Zaalis Test A ${tag}` })).ok, true);
    const session = await manager.start({ userId: 'desktop-test', permissionMode: 'auto' });
    const seen = await manager.execute(session, { action: 'inspect', include_ocr: false });
    assert.ok(!seen.error, seen.text);
    // Something else (here, the test) brings B to the front.
    assert.equal((await call({ action: 'activate_app', path: `Zaalis Test B ${tag}` })).ok, true);
    await sleep(300);
    const result = await manager.execute(session, { action: 'batch', actions: [{ action: 'type', text: 'intrus' }, { action: 'key', key: 'enter' }] });
    assert.equal(result.error, true, result.text);
    assert.match(result.text, /Zaalis Test A .*Zaalis Test B/);
    // Nothing reached B (nor A).
    await sleep(300);
    assert.deepEqual([second.state().items, second.state().submitted], [[], false]);
    assert.deepEqual([first.state().items, first.state().submitted], [[], false]);

    // A dialog opened by a click of the same batch is expected.
    const look = await manager.execute(session, { action: 'inspect', include_ocr: false });
    const data = JSON.parse(look.text.slice(look.text.lastIndexOf('Données structurées : ') + 'Données structurées : '.length));
    const button = data.ui.elements.find((element) => element.label === 'Ouvrir la boîte');
    assert.ok(button, 'the dialog button is visible');
    const dialog = await manager.execute(session, { action: 'batch', actions: [{ action: 'click', x: button.center[0], y: button.center[1] }, { action: 'wait', seconds: 0.4 }, { action: 'type', text: '4242' }, { action: 'key', key: 'enter' }] });
    assert.ok(!dialog.error, dialog.text);
    await sleep(300);
    assert.equal(second.state().code, '4242');
    await manager.complete(session);
  } finally {
    first.close();
    second.close();
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
  }
});

test('« Arrêter » relâche une touche maintenue par le pont Windows', { skip, timeout: 60000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-desktop-test-'));
  const app = await launch(temp, `Zaalis Test Hold ${process.pid}`, 120);
  const manager = new AutomationManager({ actionHandler: (body, options) => call(body, {}, options) });
  try {
    assert.equal((await call({ action: 'activate_app', path: `Zaalis Test Hold ${process.pid}` })).ok, true);
    const session = await manager.start({ userId: 'desktop-test', permissionMode: 'auto' });
    const holding = manager.execute(session, { action: 'hold_key', key: 'shift', seconds: 8 });
    await sleep(1500);
    const started = Date.now();
    await manager.stop(session);
    const result = await holding;
    assert.equal(result.blocked, true);
    assert.ok(Date.now() - started < 3000, 'the stop did not wait for the end of the hold');
    // Shift is up again (GetAsyncKeyState through the bridge's own release report).
    const probe = await call({ action: 'release_inputs', keys: ['shift'], buttons: [] });
    assert.equal(probe.ok, true);
    assert.deepEqual(probe.released, [], 'shift was already released by the stop');
    assert.ok(app.state());
  } finally {
    app.close();
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
  }
});

test('un clic renvoie l’état stable de la fenêtre ; wait_for trouve un texte', { skip, timeout: 90000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-desktop-test-'));
  const title = `Zaalis Test Look ${process.pid}`;
  const app = await launch(temp, title, 140);
  const manager = new AutomationManager({ lookAfter: true, actionHandler: (body, options) => call(body, {}, options) });
  try {
    assert.equal((await call({ action: 'activate_app', path: title })).ok, true);
    const session = await manager.start({ userId: 'desktop-test', permissionMode: 'auto' });
    const look = await manager.execute(session, { action: 'inspect' });
    const data = JSON.parse(look.text.slice(look.text.lastIndexOf('Données structurées : ') + 'Données structurées : '.length));
    const target = data.ui.elements.find((element) => element.label === 'Valider');
    const clicked = await manager.execute(session, { action: 'click', x: target.center[0], y: target.center[1] });
    assert.ok(!clicked.error, clicked.text);
    assert.match(clicked.text, /Écran stable après \d+ ms\. Nouvel état .*changements seulement/);
    assert.match(clicked.text, /Validé/);
    assert.equal(app.state().validated, true);
    const waited = await manager.execute(session, { action: 'wait_for', text: 'Validé', timeout: 5 });
    assert.match(waited.text, /« Validé » est là après/);
    await manager.complete(session);
  } finally {
    app.close();
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
  }
});

test('une consigne urgente, puis une reprise en main, coupent un geste réel et relâchent la touche', { skip, timeout: 60000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-desktop-test-'));
  const title = `Zaalis Test Steer ${process.pid}`;
  const app = await launch(temp, title, 200);
  const manager = new AutomationManager({ actionHandler: (body, options) => call(body, {}, options) });
  try {
    assert.equal((await call({ action: 'activate_app', path: title })).ok, true);
    const session = await manager.start({ userId: 'desktop-test', permissionMode: 'auto' });
    for (const cut of [() => manager.interrupt(session), () => manager.pause(session)]) {
      const holding = manager.execute(session, { action: 'hold_key', key: 'shift', seconds: 8 });
      await sleep(1500);
      const started = Date.now();
      await cut();
      const result = await holding;
      assert.equal(result.blocked, true);
      assert.ok(Date.now() - started < 3000, 'the cut did not wait for the end of the hold');
      const probe = await call({ action: 'release_inputs', keys: ['shift'], buttons: [] });
      assert.deepEqual(probe.released, [], 'shift was already released');
    }
    // Paused: the session is not stopped, and goes on once handed back.
    assert.equal(session.state, 'paused');
    await manager.resume(session);
    const next = await manager.execute(session, { action: 'key', key: 'escape' });
    assert.ok(!next.blocked && !next.error, next.text);
    await manager.complete(session);
    assert.ok(app.state());
  } finally {
    app.close();
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
  }
});
