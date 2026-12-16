'use strict';

// Lot 4: annotations on the user's screen, checked on the real desktop (only
// with ZAALIS_DESKTOP_TESTS=1, on the test application this file opens).
// The marks are excluded from captures, so where they land is checked in a
// second, capturable mode (ZAALIS_ANNOTATE_CAPTURABLE=1, read when the
// drawing process starts).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn, execFileSync } = require('child_process');
const { call, stopAnnotator } = require('../src/runtime/windows-computer');
const { AutomationManager } = require('../src/runtime/automation-manager');

const enabled = process.platform === 'win32' && process.env.ZAALIS_DESKTOP_TESTS === '1';
const skip = !enabled && 'set ZAALIS_DESKTOP_TESTS=1 on Windows (opens and drives test windows)';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function decodePng(base64) {
  const png = Buffer.from(base64, 'base64');
  let pos = 8, width = 0, height = 0, channels = 3;
  const chunks = [];
  while (pos < png.length) {
    const length = png.readUInt32BE(pos), type = png.toString('ascii', pos + 4, pos + 8), data = png.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); channels = data[9] === 6 ? 4 : 3; }
    if (type === 'IDAT') chunks.push(data);
    pos += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(chunks)), stride = width * channels, rgb = Buffer.alloc(width * height * 3);
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? line[i - channels] : 0, b = previous[i], c = i >= channels ? previous[i - channels] : 0;
      if (filter === 1) line[i] += a; else if (filter === 2) line[i] += b; else if (filter === 3) line[i] += (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); line[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
    }
    for (let x = 0; x < width; x++) line.copy(rgb, (y * width + x) * 3, x * channels, x * channels + 3);
    previous = line;
  }
  return { width, height, rgb };
}

// The annotation violet (#B36CFF), not the test application's greys.
function violet(image) {
  let count = 0, sumX = 0, sumY = 0;
  for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
    const i = (y * image.width + x) * 3, [r, g, b] = [image.rgb[i], image.rgb[i + 1], image.rgb[i + 2]];
    if (r > 150 && b > 200 && g < 140) { count++; sumX += x; sumY += y; }
  }
  return count ? { count, x: sumX / count, y: sumY / count } : { count: 0 };
}

async function launch(title) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-annotate-test-'));
  const stateFile = path.join(temp, 'state.json');
  const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'scripts', 'live-agent', 'test-app.ps1'), '-Title', title, '-StateFile', stateFile], { stdio: 'ignore' });
  for (let i = 0; i < 100 && !fs.existsSync(stateFile); i++) await sleep(100);
  assert.ok(fs.existsSync(stateFile), `${title} started`);
  return { state: () => JSON.parse(fs.readFileSync(stateFile, 'utf8').replace(/^﻿/, '')), close: () => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} } };
}

test('« montre-moi » : le cercle tombe sur le bon bouton, n’est pas dans la capture, et l’IA ne clique pas', { skip, timeout: 120000 }, async (t) => {
  const title = `Zaalis Annotate ${process.pid}`;
  const app = await launch(title);
  t.after(() => { app.close(); stopAnnotator(); delete process.env.ZAALIS_ANNOTATE_CAPTURABLE; });
  const manager = new AutomationManager({ actionHandler: (body, options) => call(body, {}, options) });
  assert.equal((await call({ action: 'activate_app', path: title })).ok, true);
  await sleep(300);
  const session = await manager.start({ userId: 'annotate-test', permissionMode: 'auto', showMe: true });
  const look = await manager.execute(session, { action: 'inspect', include_ocr: false });
  const data = JSON.parse(look.text.slice(look.text.lastIndexOf('Données structurées : ') + 'Données structurées : '.length));
  const button = data.ui.elements.find((element) => element.label === 'Valider' && element.role === 'Button');
  assert.ok(button, 'Valider in the tree');
  const [bx, by, bw, bh] = button.frame;
  const capture = session.lastCapture;
  // The button on the screen, and an area around it to look at.
  const screen = { x: capture.x + bx * capture.scaleX, y: capture.y + by * capture.scaleY, width: bw * capture.scaleX, height: bh * capture.scaleY };
  const around = { action: 'inspect', target: 'region', x: Math.round(screen.x - 90), y: Math.round(screen.y - 90), width: Math.round(screen.width + 180), height: Math.round(screen.height + 180), include_ui: false, include_ocr: false, max_dimension: 4096 };
  const marks = async () => violet(decodePng((await call(around, {}, {})).image));
  assert.equal((await marks()).count, 0, 'no violet before');

  // In show-me mode a click is refused: the user acts.
  const click = await manager.execute(session, { action: 'click', x: button.center[0], y: button.center[1] });
  assert.equal(click.blocked, true);
  assert.match(click.text, /montre-moi/);
  await sleep(300);
  assert.equal(app.state().validated, false, 'the agent did not click');

  // Where it lands: drawn in a capturable window, the ring is centred on the
  // button (coordinates of the model's image, mapped to the screen).
  process.env.ZAALIS_ANNOTATE_CAPTURABLE = '1';
  stopAnnotator();
  const shown = await manager.execute(session, { action: 'annotate', shapes: [{ shape: 'circle', x: bx, y: by, width: bw, height: bh }], seconds: 3 });
  assert.ok(!shown.error && !shown.blocked, shown.text);
  assert.match(shown.text, /^Annotation affichée .* 3 s : cercle\./);
  await sleep(400);
  const ring = await marks();
  assert.ok(ring.count > 300, `ring drawn (${ring.count} violet pixels)`);
  assert.ok(Math.abs(ring.x - (90 + screen.width / 2)) <= 4, `ring centred on the button horizontally (${ring.x})`);
  assert.ok(Math.abs(ring.y - (90 + screen.height / 2)) <= 4, `ring centred on the button vertically (${ring.y})`);
  await manager.execute(session, { action: 'annotate', clear: true });
  // A label alone, below the button.
  const label = await manager.execute(session, { action: 'annotate', shapes: [{ shape: 'text', x: bx, y: by + bh + 10, text: 'Cliquez ici' }], seconds: 3 });
  assert.match(label.text, /texte « Cliquez ici »/);
  await sleep(400);
  const tag = await marks();
  assert.ok(tag.count > 50 && tag.y > 90 + screen.height, `label drawn below the button (${tag.count}, ${tag.y})`);
  const cleared = await manager.execute(session, { action: 'annotate', clear: true });
  assert.match(cleared.text, /effacées/);
  await sleep(300);
  assert.equal((await marks()).count, 0, 'cleared');

  // An arrow points at its x, y.
  const arrow = await manager.execute(session, { action: 'annotate', shapes: [{ shape: 'arrow', x: bx + bw / 2, y: by + bh / 2, from_x: bx + bw / 2 - 60, from_y: by + bh / 2 - 60 }], seconds: 2 });
  assert.ok(!arrow.error, arrow.text);
  await sleep(400);
  const tip = await marks();
  assert.ok(tip.count > 50, 'arrow drawn');
  assert.ok(tip.x < 90 + screen.width / 2 && tip.y < 90 + screen.height / 2, 'the shaft comes from the upper left');
  await manager.execute(session, { action: 'annotate', clear: true });

  // As shipped: excluded from captures, the model never sees its marks.
  delete process.env.ZAALIS_ANNOTATE_CAPTURABLE;
  stopAnnotator();
  const hidden = await manager.execute(session, { action: 'annotate', shapes: [{ shape: 'box', x: bx, y: by, width: bw, height: bh }], seconds: 3 });
  assert.ok(!hidden.error, hidden.text);
  await sleep(400);
  assert.equal((await marks()).count, 0, 'not in the capture');
  // The user's click goes through the drawing to the button (the test
  // clicks, as the user would).
  await call({ action: 'click', x: Math.round(screen.x + screen.width / 2), y: Math.round(screen.y + screen.height / 2) }, {}, {});
  await sleep(400);
  assert.equal(app.state().validated, true, 'click through the annotation');
  await manager.complete(session);
});

test('le halo d’activité et sa barre n’apparaissent pas dans les captures du modèle', { skip, timeout: 60000 }, async (t) => {
  t.after(() => call({ action: 'overlay_stop' }, {}));
  const edge = async (engine) => {
    const image = decodePng((await call({ action: 'observe', max_dimension: 1600 }, {}, { engine })).image);
    let count = 0, total = 0;
    for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
      if (x >= 12 && x < image.width - 12 && y >= 12 && y < image.height - 12) continue;
      const i = (y * image.width + x) * 3, [r, g, b] = [image.rgb[i], image.rgb[i + 1], image.rgb[i + 2]];
      total++; if (b > 120 && r > 60 && b > g + 50 && r > g + 20) count++;
    }
    return count / total;
  };
  const before = { powershell: await edge('powershell'), native: await edge('native') };
  assert.equal((await call({ action: 'overlay_start' }, { port: 1, secret: 'x'.repeat(32) })).ok, true);
  await sleep(4000);
  for (const engine of ['powershell', 'native']) {
    const during = await edge(engine);
    // Before the fix a third of the image border was violet.
    assert.ok(during <= before[engine] + 0.01, `${engine}: halo in the capture (${Math.round(during * 100)} % of the border violet)`);
  }
});
