'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AutomationManager, SENSITIVE_TARGET, normalizeAction, isSensitive, visualChange } = require('../src/runtime/automation-manager');

function onPlatform(platform, check) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try { check(); }
  finally { Object.defineProperty(process, 'platform', original); }
}

test('activate_app conserve les applications Windows admises', () => {
  onPlatform('win32', () => {
    for (const path of ['notepad', 'C:\\Windows\\System32\\notepad.exe']) {
      assert.equal(normalizeAction({ action: 'activate_app', path })?.path, path);
    }
    for (const path of ['C:\\temp\\..\\bad.exe', 'C:\\temp\\bad.sh', '/bin/sh']) {
      assert.equal(normalizeAction({ action: 'activate_app', path }), null);
    }
  });
});

test('activate_app limite les lanceurs Linux', () => {
  onPlatform('linux', () => {
    for (const path of ['chrome', 'gedit.desktop', '/usr/share/applications/firefox.desktop', '/usr/local/share/applications/code.desktop', '~/.local/share/applications/local.desktop', '/var/lib/flatpak/exports/share/applications/org.example.App.desktop']) {
      assert.equal(normalizeAction({ action: 'activate_app', path })?.path, path);
    }
    for (const path of ['/bin/sh', '/tmp/x.sh', '/tmp/x.desktop', '/usr/share/applications/../x.desktop', 'notepad', 'explorer', 'edge', 'msedge']) {
      assert.equal(normalizeAction({ action: 'activate_app', path }), null);
    }
  });
});

test('activate_app limite les applications macOS', () => {
  onPlatform('darwin', () => {
    for (const path of ['Safari', 'Google Chrome', 'Visual Studio Code', '/Applications/Safari.app', '/System/Applications/Notes.app', '~/Applications/Calculator.app']) {
      assert.equal(normalizeAction({ action: 'activate_app', path })?.path, path);
    }
    for (const path of ['/tmp/Evil.app', '/Applications/../Evil.app', '/bin/sh', 'Other App', 'Safari.app']) {
      assert.equal(normalizeAction({ action: 'activate_app', path }), null);
    }
  });
});

test('activate_app accepte sous Windows le nom affiché dans le menu Démarrer', () => {
  onPlatform('win32', () => {
    for (const path of ['Blender', 'Paint 3D', 'Bloc-notes', 'Calculatrice', 'Visual Studio Code']) {
      assert.equal(normalizeAction({ action: 'activate_app', path })?.path, path);
    }
    for (const path of ['a/b', 'C:\\temp\\bad.sh', ' Blender', 'x'.repeat(81), 'nom;commande']) {
      assert.equal(normalizeAction({ action: 'activate_app', path }), null, path);
    }
  });
});

test('les gestes de souris et de clavier sont validés et bornés', () => {
  assert.deepEqual(normalizeAction({ action: 'double_click', x: 10, y: 20, modifiers: ['ctrl', 'bogus'] }), { action: 'double_click', x: 10, y: 20, modifiers: ['ctrl'] });
  assert.deepEqual(normalizeAction({ action: 'click', x: 1, y: 2, button: 'middle' }), { action: 'click', x: 1, y: 2, button: 'middle' });
  assert.equal(normalizeAction({ action: 'click', x: 1, y: 2, button: 'weird' }).button, 'left');
  assert.equal(normalizeAction({ action: 'drag', x: 1, y: 2 }), null);
  assert.deepEqual(normalizeAction({ action: 'drag', x: 1, y: 2, to_x: 30, to_y: 40, duration: 0.5 }), { action: 'drag', x: 1, y: 2, to_x: 30, to_y: 40, duration: 0.5 });
  assert.deepEqual(normalizeAction({ action: 'scroll', dy: 3, x: 5, y: 6 }), { action: 'scroll', dx: 0, dy: 3, x: 5, y: 6 });
  assert.deepEqual(normalizeAction({ action: 'scroll', dy: -2 }), { action: 'scroll', dx: 0, dy: -2 });
  assert.deepEqual(normalizeAction({ action: 'wait', seconds: 2.5 }), { action: 'wait', seconds: 2.5 });
  assert.deepEqual(normalizeAction({ action: 'wait', seconds: 60 }), { action: 'wait', seconds: 1 });
  assert.deepEqual(normalizeAction({ action: 'key', key: 'Down', repeat: 5 }), { action: 'key', key: 'down', modifiers: [], repeat: 5 });
  assert.equal(normalizeAction({ action: 'key', key: 'down', repeat: 500 }).repeat, undefined);
  // Without an index `display` means every screen; OCR no longer needs the image.
  const inspect = normalizeAction({ action: 'inspect', target: 'display', include_image: false });
  assert.equal('display_index' in inspect, false);
  assert.equal(inspect.include_ocr, true);
  assert.equal(normalizeAction({ action: 'inspect', target: 'display', display_index: 1 }).display_index, 1);
  assert.equal(normalizeAction({ action: 'observe', display_index: 2 }).display_index, 2);
});

test('le filtre sensible vise les secrets, pas les mots ordinaires', () => {
  assert.equal(isSensitive({ action: 'type', text: 'Supprimer le brouillon puis envoyer le compte rendu' }), false);
  assert.equal(isSensitive({ action: 'type', text: 'Acheter du pain' }), false);
  assert.equal(isSensitive({ action: 'type', text: 'Mon mot de passe est hunter2' }), true);
  assert.equal(isSensitive({ action: 'type', text: 'code de vérification 123456' }), true);
  assert.equal(isSensitive({ action: 'type', text: '4111 1111 1111 1111' }), true);
  assert.equal(isSensitive({ action: 'type', text: 'Commande n° 4111 1111 1111 1112' }), false);
  assert.equal(isSensitive({ action: 'key', key: 'delete', modifiers: ['shift'] }), true);
  assert.equal(isSensitive({ action: 'key', key: 'delete', modifiers: [] }), false);
  // The pattern the bridge applies to button labels (.NET: case-insensitive).
  const target = new RegExp(SENSITIVE_TARGET, 'i');
  for (const label of ['Supprimer le fichier', 'Envoyer', 'Payer maintenant', 'Place order', 'Vider la corbeille']) assert.match(label, target, label);
  for (const label of ['Valider', 'Format', 'Enregistrer', 'PayPal', 'Fichier']) assert.doesNotMatch(label, target, label);
});

test('la signature visuelle mesure la part de l’image qui a changé', () => {
  const grey = (level, cells = 2304) => level.toString(16).padStart(2, '0').repeat(cells);
  assert.equal(visualChange(grey(128), grey(128)), 0);
  assert.equal(visualChange(grey(128), grey(131)), 0);
  assert.equal(visualChange(grey(128), grey(200)), 1);
  assert.equal(visualChange(grey(128), grey(128, 10)), null);
  assert.equal(visualChange('', grey(1)), null);
});

async function session(replies, permissionMode = 'auto') {
  const sent = [];
  const manager = new AutomationManager({
    actionHandler: async (body) => {
      if (['status', 'overlay_start', 'overlay_stop'].includes(body.action)) return { ok: true, accessibility: true, screenRecording: true };
      sent.push(body);
      const reply = replies[body.action];
      return typeof reply === 'function' ? reply(body) : (reply || { ok: true });
    },
  });
  return { manager, sent, session: await manager.start({ userId: 'u', permissionMode }) };
}

test('les coordonnées de l’image sont converties vers l’écran, glisser compris', async () => {
  const { manager, sent, session: s } = await session({
    observe: { ok: true, image: 'aW1n', target: 'display', capture: { x: 100, y: 0, width: 2000, height: 1000 }, image_width: 1000, image_height: 500 },
  });
  await manager.execute(s, { action: 'observe' });
  await manager.execute(s, { action: 'drag', x: 10, y: 20, to_x: 110, to_y: 220 });
  await manager.execute(s, { action: 'scroll', x: 50, y: 50, dy: 3 });
  await manager.execute(s, { action: 'double_click', x: 1, y: 1 });
  assert.deepEqual(sent[1], { action: 'drag', x: 120, y: 40, to_x: 320, to_y: 440 });
  assert.deepEqual(sent[2], { action: 'scroll', dx: 0, dy: 3, x: 200, y: 100 });
  assert.equal(sent[3].x, 102);
  // Autonomous mode: the bridge is not asked to vet the button.
  assert.equal(sent[3].guard, undefined);
});

test('hors mode autonome, les clics portent le garde et confirm le lève', async () => {
  const { manager, sent, session: s } = await session({}, 'supervised');
  await manager.execute(s, { action: 'triple_click', x: 1, y: 1 });
  await manager.execute(s, { action: 'click', x: 1, y: 1, confirm: true });
  assert.equal(sent[0].guard, SENSITIVE_TARGET);
  assert.equal(sent[1].guard, undefined);
  assert.equal(sent[1].confirm, undefined);
});

test('le mode autonome ne bloque plus les mots sensibles, sauf un numéro de carte', async () => {
  const auto = await session({});
  const typed = await auto.manager.execute(auto.session, { action: 'type', text: 'Mon mot de passe Wi-Fi est dans le coffre' });
  assert.equal(typed.blocked, undefined);
  const card = await auto.manager.execute(auto.session, { action: 'type', text: '4111 1111 1111 1111' });
  assert.equal(card.blocked, true);
  assert.match(card.text, /numéro de carte/);
  const pasted = await auto.manager.execute(auto.session, { action: 'batch', actions: [{ action: 'clipboard_write', text: '4111111111111111' }] });
  assert.equal(pasted.blocked, true);
  const semi = await session({}, 'semi');
  const asked = await semi.manager.execute(semi.session, { action: 'type', text: 'mot de passe : hunter2' });
  assert.equal(asked.blocked, true);
  assert.match(asked.text, /request_user_input.*"confirm": true/);
  const confirmed = await semi.manager.execute(semi.session, { action: 'type', text: 'mot de passe : hunter2', confirm: true });
  assert.equal(confirmed.blocked, undefined);
});

test('ask renvoie vers request_user_input au lieu de bloquer', async () => {
  const { manager, sent, session: s } = await session({});
  const result = await manager.execute(s, { action: 'ask', question: 'On continue ?' });
  assert.equal(result.blocked, undefined);
  assert.match(result.text, /request_user_input/);
  assert.equal(sent.length, 0);
});

test('nouveaux gestes : validation de triple clic, bouton, maintien, presse-papiers, zoom', () => {
  assert.deepEqual(normalizeAction({ action: 'triple_click', x: 3, y: 4, modifiers: ['shift'] }), { action: 'triple_click', x: 3, y: 4, modifiers: ['shift'] });
  assert.deepEqual(normalizeAction({ action: 'mouse_down', button: 'right' }), { action: 'mouse_down', button: 'right' });
  assert.deepEqual(normalizeAction({ action: 'mouse_up', x: 5, y: 6 }), { action: 'mouse_up', button: 'left', x: 5, y: 6 });
  assert.deepEqual(normalizeAction({ action: 'hold_key', key: 'Shift', seconds: 2 }), { action: 'hold_key', key: 'shift', modifiers: [], seconds: 2 });
  assert.equal(normalizeAction({ action: 'hold_key', key: 'a', seconds: 60 }).seconds, 1);
  assert.equal(normalizeAction({ action: 'clipboard_write', text: '' }), null);
  assert.deepEqual(normalizeAction({ action: 'clipboard_read' }), { action: 'clipboard_read' });
  assert.deepEqual(normalizeAction({ action: 'cursor_position' }), { action: 'cursor_position' });
  assert.equal(normalizeAction({ action: 'zoom', x: 1, y: 1 }), null);
  assert.equal(normalizeAction({ action: 'zoom', x: 1, y: 1, width: 100, height: 50 }).max_dimension, 1600);
  // Batches: 1 to 20 gestures, no capture or nested batch, 30 s of waiting at most.
  assert.equal(normalizeAction({ action: 'batch', actions: [] }), null);
  assert.equal(normalizeAction({ action: 'batch', actions: [{ action: 'inspect' }] }), null);
  assert.equal(normalizeAction({ action: 'batch', actions: [{ action: 'batch', actions: [] }] }), null);
  assert.equal(normalizeAction({ action: 'batch', actions: Array.from({ length: 21 }, () => ({ action: 'key', key: 'a' })) }), null);
  assert.equal(normalizeAction({ action: 'batch', actions: [{ action: 'wait', seconds: 10 }, { action: 'wait', seconds: 10 }, { action: 'hold_key', key: 'a', seconds: 10 }, { action: 'wait', seconds: 1 }] }), null);
  assert.equal(normalizeAction({ action: 'batch', actions: [{ action: 'click', x: 1, y: 1 }, { action: 'type', text: 'ok' }, { action: 'key', key: 'enter' }] }).actions.length, 3);
});

test('un batch part en un seul appel, coordonnées converties, et rend chaque étape', async () => {
  const { manager, sent, session: s } = await session({
    observe: { ok: true, image: 'aW1n', target: 'display', capture: { x: 0, y: 0, width: 2000, height: 1000 }, image_width: 1000, image_height: 500 },
    batch: (body) => ({ ok: true, steps: body.actions.map((step) => step.action === 'clipboard_read' ? { ok: true, text: 'copié' } : step.action === 'cursor_position' ? { ok: true, x: 400, y: 200 } : { ok: true }) }),
  });
  await manager.execute(s, { action: 'observe' });
  const result = await manager.execute(s, { action: 'batch', actions: [{ action: 'click', x: 10, y: 10 }, { action: 'type', text: 'Bonjour' }, { action: 'key', key: 'enter' }, { action: 'clipboard_read' }, { action: 'cursor_position' }] });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].action, 'batch');
  assert.deepEqual(sent[1].actions[0], { action: 'click', x: 20, y: 20, button: 'left' });
  assert.match(result.text, /Batch : 5\/5 gestes effectués/);
  assert.match(result.text, /presse-papiers : 5 caractères .*«copié»/);
  assert.match(result.text, /Pointeur en \(200, 100\) dans la dernière image/);
  assert.equal(s.pendingVerification.action, 'batch');
});

test('un batch arrêté dit à quelle étape et pourquoi', async () => {
  const { manager, session: s } = await session({ batch: { ok: false, steps: [{ ok: true }, { ok: false, error: 'password-field' }] } });
  const result = await manager.execute(s, { action: 'batch', actions: [{ action: 'click', x: 1, y: 1 }, { action: 'type', text: 'x' }, { action: 'key', key: 'enter' }] });
  assert.equal(result.blocked, true);
  assert.match(result.text, /1\/3 gestes effectués .* arrêt à l’étape 2 \(type\) — le champ actif est un mot de passe/);
  const invalid = await manager.execute(s, { action: 'batch', actions: [{ action: 'click', x: 1, y: 1 }, { action: 'observe' }] });
  assert.match(invalid.text, /étape 2 « observe » non autorisée/);
});

test('zoom capture une région, garde la vérification en attente et recale les coordonnées', async () => {
  const { manager, sent, session: s } = await session({
    observe: { ok: true, image: 'aW1n', target: 'display', capture: { x: 0, y: 0, width: 2000, height: 1000 }, image_width: 1000, image_height: 500 },
    inspect: (body) => ({ ok: true, image: 'aW1n', target: 'region', capture: { x: body.x, y: body.y, width: body.width, height: body.height }, image_width: 800, image_height: 400, ocr: [{ text: 'petit', frame: [1, 1, 2, 2], center: [2, 2] }] }),
  });
  await manager.execute(s, { action: 'observe' });
  await manager.execute(s, { action: 'click', x: 1, y: 1 });
  const zoom = await manager.execute(s, { action: 'zoom', x: 100, y: 50, width: 200, height: 100 });
  assert.deepEqual([sent[2].action, sent[2].target, sent[2].x, sent[2].y, sent[2].width, sent[2].height, sent[2].include_ui], ['inspect', 'region', 200, 100, 400, 200, false]);
  assert.equal(zoom.images.length, 1);
  assert.match(zoom.text, /Zoom ×2 .* 1 lignes de texte OCR/);
  assert.equal(s.pendingVerification.action, 'click');
  // The next click is in the zoomed image's pixels.
  await manager.execute(s, { action: 'click', x: 400, y: 200 });
  assert.equal(sent[3].x, 400 / 2 + 200);
});

test('un clic irréversible ou un champ mot de passe renvoie un refus clair', async () => {
  const { manager, session: s } = await session({
    click: { ok: false, error: 'sensitive-target', target: 'Supprimer le fichier' },
    type: { ok: false, error: 'password-field' },
    activate_app: { ok: false, error: 'application-not-found', suggestions: ['Blender 5.2'] },
  });
  const click = await manager.execute(s, { action: 'click', x: 1, y: 1 });
  assert.equal(click.blocked, true);
  assert.match(click.text, /« Supprimer le fichier » déclenche une action irréversible.*"confirm": true/);
  const typed = await manager.execute(s, { action: 'type', text: 'bonjour' });
  assert.equal(typed.blocked, true);
  assert.match(typed.text, /mot de passe/);
  const app = await manager.execute(s, { action: 'activate_app', path: 'notepad' });
  assert.equal(app.error, true);
  assert.match(app.text, /Noms proches : Blender 5\.2/);
  assert.deepEqual(s.events.filter((e) => e.type === 'sensitive_blocked').length, 2);
});

test('wait patiente sans toucher au bureau', async () => {
  const { manager, sent, session: s } = await session({});
  const started = Date.now();
  const result = await manager.execute(s, { action: 'wait', seconds: 0.2 });
  assert.ok(Date.now() - started >= 190);
  assert.match(result.text, /Attente de 0\.2 s terminée/);
  assert.equal(sent.length, 0);
});

test('après une action, l’inspection dit si l’écran a vraiment changé', async () => {
  let signature = '80'.repeat(2304);
  const shot = () => ({ ok: true, image: 'aW1n', target: 'active_window', capture: { x: 0, y: 0, width: 800, height: 600 }, image_width: 800, image_height: 600, signature, ocr: [{ text: 'Titre', frame: [1, 2, 3, 4], center: [2, 4] }], ui: { elements: [{ role: 'Button', label: 'OK', frame: [0, 0, 10, 10], center: [5, 5] }] }, displays: [{ index: 0, primary: true, x: 0, y: 0, width: 800, height: 600 }, { index: 1, primary: false, x: 800, y: 0, width: 1920, height: 1080 }], open_windows: [{ title: 'Bloc-notes', app: 'notepad' }] });
  const { manager, session: s } = await session({ inspect: (body) => ({ ...shot(), target: body.target }) });
  const first = await manager.execute(s, { action: 'inspect' });
  assert.match(first.text, /1 éléments d’interface, 1 lignes de texte OCR/);
  assert.match(first.text, /2 écrans : #0 800×600 \(principal\), #1 1920×1080/);
  assert.match(first.text, /"open_windows":\[\{"title":"Bloc-notes","app":"notepad"\}\]/);
  assert.doesNotMatch(first.text, /signature|8080/);
  await manager.execute(s, { action: 'click', x: 5, y: 5 });
  const unchanged = await manager.execute(s, { action: 'inspect' });
  assert.match(unchanged.text, /Vérification après click : AUCUN changement visible/);
  await manager.execute(s, { action: 'key', key: 'enter' });
  signature = 'f0'.repeat(576) + '80'.repeat(1728);
  const changed = await manager.execute(s, { action: 'inspect' });
  assert.match(changed.text, /Vérification après key : l’écran a changé \(≈ 25 % de l’image\)/);
  // A capture of another target is not compared with this one.
  await manager.execute(s, { action: 'type', text: 'x' });
  const other = await manager.execute(s, { action: 'inspect', target: 'display' });
  assert.match(other.text, /pas de capture précédente de cette cible/);
});

test('Arrêter coupe le geste en cours, la pause, et appelle les gestionnaires d’arrêt', async () => {
  const sent = [];
  let cut = null;
  const manager = new AutomationManager({
    actionHandler: async (body, options = {}) => {
      if (['status', 'overlay_start', 'overlay_stop'].includes(body.action)) return { ok: true, accessibility: true, screenRecording: true };
      sent.push(body);
      if (body.action !== 'hold_key') return { ok: true };
      // A held key that only ends when the stop kills it.
      return new Promise((resolve) => options.signal.addEventListener('abort', () => { cut = Date.now(); resolve({ ok: false, error: 'stopped' }); }, { once: true }));
    },
  });
  const s = await manager.start({ userId: 'u', permissionMode: 'auto' });
  const reasons = [];
  manager.onStop(s, async (reason) => { await new Promise((resolve) => setTimeout(resolve, 30)); reasons.push(reason); });
  const holding = manager.execute(s, { action: 'hold_key', key: 'w', modifiers: ['shift'], seconds: 10 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const snapshot = await manager.stop(s, 'Arrêt test');
  assert.equal(snapshot.state, 'stopped');
  assert.deepEqual(reasons, ['Arrêt test']);
  const held = await holding;
  assert.equal(held.blocked, true);
  assert.match(held.text, /arrêtée par l’utilisateur/);
  assert.ok(cut, 'the gesture in flight was aborted');
  // What the cut gesture held is released, and only that.
  const release = sent.find((body) => body.action === 'release_inputs');
  assert.deepEqual(release, { action: 'release_inputs', keys: ['shift', 'w'], buttons: [] });
  // Nothing reaches the desktop any more.
  const count = sent.length;
  const after = await manager.execute(s, { action: 'click', x: 1, y: 1 });
  assert.equal(after.blocked, true);
  assert.equal(sent.length, count);
  // A second stop waits for the first and changes nothing.
  assert.equal((await manager.stop(s)).state, 'stopped');
  assert.equal(reasons.length, 1);
});

test('une pause est interrompue par Arrêter et un bouton resté enfoncé est relâché', async () => {
  const { manager, sent, session: s } = await session({});
  await manager.execute(s, { action: 'mouse_down', x: 5, y: 5, button: 'right' });
  const started = Date.now();
  const waiting = manager.execute(s, { action: 'wait', seconds: 5 });
  setTimeout(() => manager.stop(s), 50);
  const waited = await waiting;
  assert.ok(Date.now() - started < 1000);
  assert.equal(waited.blocked, true);
  assert.deepEqual(sent.find((body) => body.action === 'release_inputs'), { action: 'release_inputs', keys: [], buttons: ['right'] });
});

test('la fin normale d’un tour ne court-circuite pas un arrêt en cours', async () => {
  const { manager, session: s } = await session({});
  let release;
  manager.onStop(s, () => new Promise((resolve) => { release = resolve; }));
  const stopping = manager.stop(s);
  await manager.complete(s);
  assert.equal(s.state, 'stopping');
  release();
  await stopping;
  assert.equal(s.state, 'stopped');
  assert.equal(s.events.filter((event) => event.type === 'completed').length, 0);
});

test('confirmer quand même : en Auto, l’option garde les confirmations', async () => {
  const manager = new AutomationManager({ actionHandler: async (body) => (body.action === 'status' ? { ok: true } : { ok: true }) });
  const plain = await manager.start({ userId: 'u', permissionMode: 'auto' });
  assert.equal((await manager.execute(plain, { action: 'type', text: 'mot de passe : hunter2' })).blocked, undefined);
  await manager.complete(plain);
  const sent = [];
  const careful = new AutomationManager({ actionHandler: async (body) => { sent.push(body); return { ok: true }; } });
  const s = await careful.start({ userId: 'u', permissionMode: 'bypass', confirmSensitive: true });
  const asked = await careful.execute(s, { action: 'type', text: 'mot de passe : hunter2' });
  assert.equal(asked.blocked, true);
  assert.match(asked.text, /"confirm": true/);
  await careful.execute(s, { action: 'click', x: 1, y: 1 });
  assert.equal(sent.at(-1).guard, SENSITIVE_TARGET, 'irreversible buttons are vetted again');
  assert.equal((await careful.execute(s, { action: 'type', text: 'mot de passe : hunter2', confirm: true })).blocked, undefined);
  assert.equal(careful.snapshot().confirmSensitive, true);
});

test('moteur du bureau : le choix de l’utilisateur accompagne chaque action', async () => {
  const seen = [];
  const manager = new AutomationManager({ actionHandler: async (body, options) => { if (body.action === 'cursor_position') seen.push(options.engine); return { ok: true }; } });
  const legacy = await manager.start({ userId: 'u', permissionMode: 'auto', engine: 'powershell' });
  await manager.execute(legacy, { action: 'cursor_position' });
  await manager.complete(legacy);
  const plain = await manager.start({ userId: 'u', permissionMode: 'auto' });
  await manager.execute(plain, { action: 'cursor_position' });
  await manager.complete(plain);
  const odd = await manager.start({ userId: 'u', permissionMode: 'auto', engine: 'autre' });
  await manager.execute(odd, { action: 'cursor_position' });
  assert.deepEqual(seen, ['powershell', undefined, undefined]);
});

test('un refus de Windows n’est jamais présenté comme un succès', async () => {
  const { manager, session: s } = await session({
    click: { ok: false, error: 'input-blocked: SendInput a insere 0/2 evenements (erreur Windows 5)' },
    type: { ok: false, error: 'input-blocked-elevated', window: 'Gestionnaire des tâches' },
  });
  const click = await manager.execute(s, { action: 'click', x: 1, y: 1 });
  assert.equal(click.error, true);
  assert.match(click.text, /n’a PAS eu lieu/);
  const typed = await manager.execute(s, { action: 'type', text: 'abc' });
  assert.equal(typed.error, true);
  assert.match(typed.text, /Gestionnaire des tâches.*administrateur/);
});

test('un batch vérifie la fenêtre de la dernière capture et s’arrête si elle change', async () => {
  const shot = { ok: true, image: 'aW1n', target: 'active_window', capture: { x: 0, y: 0, width: 100, height: 100 }, image_width: 100, image_height: 100, foreground: { hwnd: '4242', pid: 7, title: 'Bloc-notes' } };
  const { manager, sent, session: s } = await session({
    inspect: shot,
    batch: { ok: false, steps: [{ ok: true }, { ok: false, error: 'foreground-changed', from: 'Bloc-notes', to: 'Messagerie' }] },
  });
  await manager.execute(s, { action: 'inspect' });
  const result = await manager.execute(s, { action: 'batch', actions: [{ action: 'click', x: 1, y: 1 }, { action: 'type', text: 'x' }] });
  assert.equal(sent.at(-1).expect_window, '4242');
  assert.equal(result.error, true);
  assert.match(result.text, /1\/2 gestes.*« Bloc-notes » → « Messagerie »/);
  // After a gesture the last capture is stale: no window is expected.
  await manager.execute(s, { action: 'key', key: 'enter' });
  await manager.execute(s, { action: 'batch', actions: [{ action: 'type', text: 'y' }] });
  assert.equal(sent.at(-1).expect_window, undefined);
});

// ── Lot 1 : l'état après un geste, sans second appel ──────────────────────
function screen({ hwnd = '10', elements, ocr = [], image = true, capture = { x: 0, y: 0, width: 400, height: 300 }, signature = '' }) {
  return { ok: true, target: 'active_window', capture, image_width: 400, image_height: 300, mime: 'image/png', ...(image ? { image: 'aW1n' } : {}), signature,
    application: 'App', foreground: { hwnd, pid: 1, title: 'App' }, ui: { application: 'App', elements, truncated: false }, ocr };
}
const button = (label, x, extra = {}) => ({ role: 'Button', label, frame: [x, 10, 40, 20], center: [x + 20, 20], ...extra });

test('un clic renvoie le nouvel état quand le pont sait le faire, en un seul appel', async () => {
  const sent = [];
  const before = screen({ elements: [button('Valider', 10), button('Annuler', 60)], ocr: [{ text: 'Prêt', center: [20, 280] }] });
  const after = { ...screen({ elements: [button('Valider', 10, { value: 'pressé' }), button('Annuler', 60), button('Fermer', 110)], ocr: [{ text: 'Validé', center: [20, 280] }] }), settled_ms: 240, stable: true };
  const manager = new AutomationManager({ lookAfter: true, actionHandler: async (body) => {
    if (['status', 'overlay_start', 'overlay_stop'].includes(body.action)) return { ok: true };
    sent.push(body);
    if (body.action === 'inspect') return before;
    return { ok: true, after };
  } });
  const s = await manager.start({ userId: 'u', permissionMode: 'auto' });
  await manager.execute(s, { action: 'inspect', max_dimension: 1200 });
  const clicked = await manager.execute(s, { action: 'click', x: 30, y: 20 });
  // The bridge is asked for the state with the model's own inspect settings.
  assert.equal(sent.length, 2);
  assert.equal(sent[1].after.action, 'inspect');
  assert.equal(sent[1].after.max_dimension, 1200);
  assert.equal(sent[1].after.max_ms, 1500);
  assert.match(clicked.text, /Action click effectuée\. Écran stable après 240 ms\. Nouvel état/);
  assert.doesNotMatch(clicked.text, /Utilise inspect/);
  // Same window and framing: only the difference, and no new picture.
  assert.match(clicked.text, /changements seulement.*1 élément\(s\) ajouté\(s\), 1 modifié\(s\), 0 disparu\(s\) ; texte OCR : 1 ligne\(s\) nouvelle\(s\), 1 disparue\(s\)/);
  const data = JSON.parse(clicked.text.slice(clicked.text.lastIndexOf('Données structurées : ') + 'Données structurées : '.length));
  assert.deepEqual(data.changes.ui.added.map((e) => e.label), ['Fermer']);
  assert.deepEqual(data.changes.ui.changed.map((e) => [e.label, e.value]), [['Valider', 'pressé']]);
  assert.deepEqual(data.changes.ocr.removed, ['Prêt']);
  assert.equal(data.unchanged_elements, 1);
  assert.equal(clicked.images, undefined);
  // The verification of the click is consumed by that state.
  assert.equal(s.pendingVerification, null);
});

test('au moindre doute, l’état complet : autre fenêtre, cadrage changé, arbre tronqué, premier regard', async () => {
  const replies = [];
  const manager = new AutomationManager({ lookAfter: true, actionHandler: async (body) => {
    if (['status', 'overlay_start', 'overlay_stop'].includes(body.action)) return { ok: true };
    return replies.shift();
  } });
  const s = await manager.start({ userId: 'u', permissionMode: 'auto' });
  const full = (result) => assert.match(result.text, /Nouvel état \(inutile de refaire inspect pour vérifier\) : Inspection : capture, /);
  // No previous capture.
  replies.push({ ok: true, after: { ...screen({ elements: [button('A', 10)] }), settled_ms: 100 } });
  full(await manager.execute(s, { action: 'key', key: 'enter' }));
  // Another window.
  replies.push({ ok: true, after: { ...screen({ hwnd: '99', elements: [button('A', 10)] }), settled_ms: 100 } });
  full(await manager.execute(s, { action: 'key', key: 'enter' }));
  // The window moved.
  replies.push({ ok: true, after: { ...screen({ hwnd: '99', elements: [button('A', 10)], capture: { x: 50, y: 0, width: 400, height: 300 } }), settled_ms: 100 } });
  full(await manager.execute(s, { action: 'key', key: 'enter' }));
  // A truncated tree cannot be compared.
  const truncated = screen({ hwnd: '99', elements: [button('A', 10)], capture: { x: 50, y: 0, width: 400, height: 300 } });
  truncated.ui.truncated = true;
  replies.push({ ok: true, after: { ...truncated, settled_ms: 100 } });
  full(await manager.execute(s, { action: 'key', key: 'enter' }));
  // A whole new screen (most things changed).
  const many = (prefix) => Array.from({ length: 60 }, (_, i) => button(`${prefix}${i}`, i));
  replies.push({ ok: true, after: { ...screen({ hwnd: '7', elements: many('a') }), settled_ms: 100 } });
  await manager.execute(s, { action: 'key', key: 'enter' });
  replies.push({ ok: true, after: { ...screen({ hwnd: '7', elements: many('b') }), settled_ms: 100 } });
  full(await manager.execute(s, { action: 'key', key: 'enter' }));
});

test('un écran qui bouge encore est signalé, une image seule changée est renvoyée', async () => {
  const replies = [];
  const manager = new AutomationManager({ lookAfter: true, actionHandler: async (body) => {
    if (['status', 'overlay_start', 'overlay_stop'].includes(body.action)) return { ok: true };
    return replies.shift();
  } });
  const s = await manager.start({ userId: 'u', permissionMode: 'auto' });
  const flat = (shade) => Array.from({ length: 64 * 36 }, () => shade).join('');
  replies.push(screen({ elements: [button('Canvas', 10)], signature: flat('20') }));
  await manager.execute(s, { action: 'inspect' });
  replies.push({ ok: true, after: { ...screen({ elements: [button('Canvas', 10)], signature: flat('c0') }), settled_ms: 1500, stable: false } });
  const result = await manager.execute(s, { action: 'drag', x: 1, y: 1, to_x: 50, to_y: 50 });
  assert.match(result.text, /bougeait encore après 1500 ms/);
  assert.match(result.text, /seule l’image a changé, nouvelle capture jointe/);
  assert.equal(result.images.length, 1);
});

test('sans prise en charge du pont (macOS, Linux), rien ne change', async () => {
  const { manager, sent, session: s } = await session({});
  const result = await manager.execute(s, { action: 'click', x: 1, y: 1 });
  assert.equal(sent[0].after, undefined);
  assert.match(result.text, /Utilise inspect après une étape significative/);
  // A bridge that ignores `after` answers as before too.
  const ignoring = new AutomationManager({ lookAfter: true, actionHandler: async () => ({ ok: true }) });
  const t = await ignoring.start({ userId: 'u', permissionMode: 'auto' });
  assert.match((await ignoring.execute(t, { action: 'click', x: 1, y: 1 })).text, /Utilise inspect/);
  // A failed gesture never carries a state.
  const failing = new AutomationManager({ lookAfter: true, actionHandler: async (body) => (body.action === 'click' ? { ok: false, error: 'boom', after: screen({ elements: [] }) } : { ok: true }) });
  const f = await failing.start({ userId: 'u', permissionMode: 'auto' });
  const failed = await failing.execute(f, { action: 'click', x: 1, y: 1 });
  assert.equal(failed.error, true);
  assert.doesNotMatch(failed.text, /Nouvel état/);
});

test('wait_for attend un texte ou un contrôle, puis donne l’état de l’écran', async () => {
  let polls = 0;
  const { manager, sent, session: s } = await session({
    inspect: () => (++polls < 3 ? screen({ elements: [button('Charger', 10)] }) : screen({ elements: [button('Charger', 10), button('Terminé', 60)] })),
  });
  const result = await manager.execute(s, { action: 'wait_for', text: 'terminé', role: 'button', timeout: 5 });
  assert.equal(polls, 3);
  assert.ok(sent.every((body) => body.action === 'inspect' && body.target === 'active_window'));
  assert.match(result.text, /« terminé » est là après \d+ ms \(Button « Terminé », center \[80, 20\]\)\. Inspection : capture/);
  assert.equal(result.images.length, 1);
  // Text read by the OCR counts too, and gone waits for it to leave.
  let shown = 2;
  const { manager: m2, session: s2 } = await session({ inspect: () => screen({ elements: [], ocr: shown-- > 0 ? [{ text: 'Chargement…', center: [5, 5] }] : [] }) });
  const gone = await m2.execute(s2, { action: 'wait_for', text: 'chargement', gone: true, timeout: 5 });
  assert.match(gone.text, /« chargement » a disparu après/);
  // Invalid without a text.
  assert.match((await m2.execute(s2, { action: 'wait_for' })).text, /action invalide/);
});

test('wait_for s’arrête au délai, ou tout de suite sur Arrêter', async () => {
  const { manager, session: s } = await session({ inspect: () => screen({ elements: [] }) });
  const started = Date.now();
  const late = await manager.execute(s, { action: 'wait_for', text: 'jamais', timeout: 0.6 });
  assert.equal(late.error, true);
  assert.match(late.text, /n’est toujours pas apparu après 0.6 s/);
  assert.ok(Date.now() - started < 3000);
  const waiting = manager.execute(s, { action: 'wait_for', text: 'jamais', timeout: 20 });
  setTimeout(() => manager.stop(s), 100);
  const stopped = await waiting;
  assert.equal(stopped.blocked, true);
});

// Lot 2: a manager whose held gesture lasts until its signal is aborted.
function holdingManager() {
  const sent = [];
  const manager = new AutomationManager({ actionHandler: async (body, options = {}) => {
    if (['status', 'overlay_start', 'overlay_stop'].includes(body.action)) return { ok: true, accessibility: true, screenRecording: true };
    sent.push(body);
    if (body.action !== 'hold_key') return { ok: true };
    return new Promise((resolve) => options.signal.addEventListener('abort', () => resolve({ ok: false, error: 'stopped' }), { once: true }));
  } });
  return { manager, sent };
}

test('une consigne urgente coupe le geste en cours sans arrêter la session', async () => {
  const { manager, sent } = holdingManager();
  const s = await manager.start({ userId: 'u', permissionMode: 'auto' });
  const holding = manager.execute(s, { action: 'hold_key', key: 'w', seconds: 10 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await manager.interrupt(s), true);
  const cut = await holding;
  assert.equal(cut.blocked, true);
  assert.match(cut.text, /interrompue par une nouvelle consigne/);
  assert.deepEqual(sent.find((body) => body.action === 'release_inputs'), { action: 'release_inputs', keys: ['w'], buttons: [] });
  // The session goes on: the next gesture reaches the desktop.
  assert.equal(s.state, 'running');
  const next = await manager.execute(s, { action: 'key', key: 'enter' });
  assert.ok(!next.blocked && !next.error, JSON.stringify(next));
  assert.equal(sent.at(-1).action, 'key');
  // Nothing in flight: nothing to interrupt.
  assert.equal(await manager.interrupt(s), false);
  // A wait is cut too.
  const waiting = manager.execute(s, { action: 'wait', seconds: 10 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const started = Date.now();
  await manager.interrupt(s);
  assert.match((await waiting).text, /interrompue par une nouvelle consigne/);
  assert.ok(Date.now() - started < 500);
});

test('reprise en main : la pause coupe le geste, la suite attend que l’utilisateur rende la main', async () => {
  const { manager, sent } = holdingManager();
  const s = await manager.start({ userId: 'u', permissionMode: 'auto' });
  const holding = manager.execute(s, { action: 'hold_key', key: 'w', modifiers: ['ctrl'], seconds: 10 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await manager.pause(s)).state, 'paused');
  const cut = await holding;
  assert.match(cut.text, /l’utilisateur a pris la main/);
  assert.deepEqual(sent.find((body) => body.action === 'release_inputs'), { action: 'release_inputs', keys: ['ctrl', 'w'], buttons: [] });
  // While paused nothing reaches the desktop; the call waits.
  const count = sent.length;
  let done = false;
  const next = manager.execute(s, { action: 'key', key: 'enter' }).then((result) => { done = true; return result; });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(done, false);
  assert.equal(sent.length, count);
  assert.equal((await manager.resume(s)).state, 'running');
  const result = await next;
  assert.ok(!result.blocked && !result.error, JSON.stringify(result));
  assert.equal(sent.at(-1).action, 'key');
});

test('Arrêter pendant une pause libère l’appel en attente', async () => {
  const { manager, sent } = holdingManager();
  const s = await manager.start({ userId: 'u', permissionMode: 'auto' });
  await manager.pause(s);
  const count = sent.length;
  const waiting = manager.execute(s, { action: 'click', x: 1, y: 1 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal((await manager.stop(s)).state, 'stopped');
  const result = await waiting;
  assert.equal(result.blocked, true);
  assert.match(result.text, /arrêtée par l’utilisateur/);
  assert.equal(sent.slice(count).filter((body) => body.action === 'click').length, 0);
  // Pausing or resuming a stopped session changes nothing.
  assert.equal((await manager.pause(s)).state, 'stopped');
  assert.equal((await manager.resume(s)).state, 'stopped');
});

test('annotate : formes validées, coordonnées de la dernière image converties vers l’écran', async () => {
  assert.equal(normalizeAction({ action: 'annotate', shapes: [] }), null);
  assert.equal(normalizeAction({ action: 'annotate', shapes: [{ shape: 'star', x: 1, y: 1 }] }), null);
  assert.equal(normalizeAction({ action: 'annotate', shapes: [{ shape: 'text', x: 1, y: 1 }] }), null, 'a text needs its text');
  assert.equal(normalizeAction({ action: 'annotate', shapes: Array.from({ length: 9 }, () => ({ shape: 'circle', x: 1, y: 1 })) }), null);
  assert.deepEqual(normalizeAction({ action: 'annotate', shape: 'box', x: 4, y: 5 }), { action: 'annotate', shapes: [{ shape: 'box', x: 4, y: 5 }], seconds: 5 });
  assert.deepEqual(normalizeAction({ action: 'annotate', clear: true, shapes: 'ignored' }), { action: 'annotate', clear: true });
  assert.equal(normalizeAction({ action: 'annotate', shapes: [{ shape: 'circle', x: 1, y: 1 }], seconds: 99 }).seconds, 5);

  const { manager, sent, session: s } = await session({
    inspect: { ok: true, capture: { x: 100, y: 50, width: 800, height: 600 }, image_width: 400, image_height: 300, image: 'png', foreground: { hwnd: '1' }, ui: { elements: [] }, ocr: [] },
    annotate: { ok: true },
  });
  await manager.execute(s, { action: 'inspect' });
  const shown = await manager.execute(s, { action: 'annotate', shapes: [
    { shape: 'circle', x: 10, y: 20, width: 30, height: 40, text: 'Valider' },
    { shape: 'arrow', x: 50, y: 60, from_x: 0, from_y: 0 },
  ], seconds: 2 });
  assert.ok(!shown.error && !shown.blocked, shown.text);
  assert.match(shown.text, /2 s : cercle « Valider », flèche\. Elle n’apparaît pas dans tes captures/);
  assert.deepEqual(sent.at(-1), { action: 'annotate', seconds: 2, shapes: [
    { shape: 'circle', x: 120, y: 90, width: 60, height: 80, text: 'Valider' },
    { shape: 'arrow', x: 200, y: 170, from_x: 100, from_y: 50 },
  ] });
  // Drawing is no gesture: nothing waits to be verified afterwards.
  assert.equal(s.pendingVerification, null);
  assert.match((await manager.execute(s, { action: 'annotate', clear: true })).text, /effacées/);
  assert.deepEqual(sent.at(-1), { action: 'annotate', clear: true });
});

test('annotate : un bureau qui ne sait pas dessiner le dit, sans faire croire que c’est affiché', async () => {
  const { manager, session: s } = await session({ annotate: { ok: false, error: 'unsupported-action:annotate' } });
  const result = await manager.execute(s, { action: 'annotate', shapes: [{ shape: 'circle', x: 1, y: 1 }] });
  assert.equal(result.error, true);
  assert.match(result.text, /annotate n’est pas disponible .*Décris l’endroit/);
});

test('mode « montre-moi » : regarder et désigner, jamais agir à la place de l’utilisateur', async () => {
  const sent = [];
  const manager = new AutomationManager({ actionHandler: async (body) => { sent.push(body.action); return body.action === 'inspect' ? { ok: true, capture: { x: 0, y: 0, width: 10, height: 10 }, image_width: 10, image_height: 10, ui: { elements: [] }, ocr: [] } : { ok: true }; } });
  const s = await manager.start({ userId: 'u', permissionMode: 'bypass', showMe: true });
  for (const action of [
    { action: 'click', x: 1, y: 1 }, { action: 'type', text: 'a' }, { action: 'key', key: 'enter' }, { action: 'scroll', dy: 3 },
    { action: 'drag', x: 1, y: 1, to_x: 2, to_y: 2 }, { action: 'clipboard_write', text: 'a' }, { action: 'activate_app', path: 'notepad' },
    { action: 'batch', actions: [{ action: 'move', x: 1, y: 1 }] },
  ]) {
    const result = await manager.execute(s, action);
    assert.equal(result.blocked, true, action.action);
    assert.match(result.text, /montre-moi.*annotate/, action.action);
  }
  assert.ok(!(await manager.execute(s, { action: 'inspect' })).blocked);
  assert.ok(!(await manager.execute(s, { action: 'annotate', shapes: [{ shape: 'box', x: 1, y: 1 }] })).blocked);
  assert.ok(!(await manager.execute(s, { action: 'cursor_position' })).blocked);
  assert.deepEqual(sent.filter((name) => !['status', 'overlay_start'].includes(name)), ['inspect', 'annotate', 'cursor_position']);
  // Without the mode, the same click goes through.
  await manager.complete(s);
  const plain = await manager.start({ userId: 'u', permissionMode: 'bypass' });
  assert.ok(!(await manager.execute(plain, { action: 'click', x: 1, y: 1 })).blocked);
});
