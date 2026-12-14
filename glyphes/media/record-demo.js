#!/usr/bin/env node
'use strict';
// Filme la VRAIE app Glyphes (servie par demo-server.js) comme sur un iPhone :
// 390×844, zones sûres iOS (47 px en haut, 34 px en bas), rendu ×3.
// Capture image par image : une horloge virtuelle injectée dans la page fait
// avancer timers, requestAnimationFrame, animations et transitions CSS d'exactement
// 1/60 s par image, donc aucune saccade même quand le navigateur rame.
//   node glyphes/media/record-demo.js   -> demo-phone.mp4 + demo-phone.json
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');

const W = 390, H = 844, DPR = 3, PORT = 8788, MODEL_PORT = 8798, FPS = 60;
const SAFE = { top: 47, bottom: 34, left: 0, right: 0 };
const OUT = path.join(__dirname, 'demo-phone.mp4');
const browserPath = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(p => fs.existsSync(p));
const frames = fs.mkdtempSync(path.join(os.tmpdir(), 'glyphes-rec-'));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'glyphes-rec-profile-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Horloge virtuelle, injectée avant les scripts de l'app.
const CLOCK = `(() => {
  const origin = Date.now(); let now = 0, tid = 1, rid = 1;
  const timers = new Map(); let rafs = new Map(); const seen = new WeakMap();
  const RealDate = Date;
  function VDate(...a) { if (!new.target) return new RealDate(origin + now).toString(); return a.length ? new RealDate(...a) : new RealDate(origin + now); }
  VDate.prototype = RealDate.prototype; VDate.now = () => origin + now; VDate.parse = RealDate.parse; VDate.UTC = RealDate.UTC;
  window.Date = VDate;
  performance.now = () => now;
  window.setTimeout = (fn, ms = 0, ...args) => { const id = tid++; timers.set(id, { at: now + Math.max(0, +ms || 0), fn, args }); return id; };
  window.setInterval = (fn, ms = 0, ...args) => { const id = tid++; const every = Math.max(1, +ms || 0); timers.set(id, { at: now + every, fn, args, every }); return id; };
  window.clearTimeout = window.clearInterval = id => { timers.delete(id); };
  window.requestAnimationFrame = fn => { const id = rid++; rafs.set(id, fn); return id; };
  window.cancelAnimationFrame = id => { rafs.delete(id); };
  window.__vtStep = ms => {
    const target = now + ms;
    for (let guard = 0; guard < 10000; guard++) {
      let pick = null;
      for (const [id, t] of timers) if (t.at <= target && (!pick || t.at < pick[1].at)) pick = [id, t];
      if (!pick) break;
      const [id, t] = pick; now = Math.max(now, t.at);
      if (t.every) t.at += t.every; else timers.delete(id);
      try { typeof t.fn === 'function' ? t.fn(...t.args) : (0, eval)(t.fn); } catch (e) { console.error(e); }
    }
    now = target;
    const list = rafs; rafs = new Map();
    for (const fn of list.values()) { try { fn(now); } catch (e) { console.error(e); } }
    for (const a of document.getAnimations()) {
      let start = seen.get(a);
      if (start === undefined) { start = now - ms; seen.set(a, start); }
      try { a.pause(); a.currentTime = now - start; } catch {}
    }
    return now;
  };
})();`;

async function main() {
    const server = spawn(process.execPath, [path.join(__dirname, 'demo-server.js')], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, PORT: String(PORT), DEMO_HOLD: '1' } });
    await new Promise(r => server.stdout.on('data', d => /glyphes demo/.test(d) && r()));
    const cdpPort = 9400 + Math.floor(Math.random() * 400);
    const browser = spawn(browserPath, [`--remote-debugging-port=${cdpPort}`, '--headless=new', `--user-data-dir=${profile}`, '--hide-scrollbars', '--lang=fr-FR',
        '--disable-spell-checking', '--disable-features=SpellCheck,SpellcheckService', '--window-size=500,1000', 'about:blank'], { stdio: 'ignore' });
    let frameNo = 0;
    try {
        let targets;
        for (let i = 0; i < 50 && !targets; i++) { await sleep(200); targets = await fetch(`http://127.0.0.1:${cdpPort}/json`).then(r => r.json()).catch(() => null); }
        const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
        await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
        let id = 0; const pending = new Map();
        ws.onmessage = e => { const msg = JSON.parse(e.data); if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); } };
        const send = (method, params = {}) => new Promise((res, rej) => { const n = ++id; pending.set(n, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: n, method, params })); });
        const js = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + expr); return r.result.value; };

        await send('Page.enable');
        await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: DPR, mobile: true });
        await send('Emulation.setSafeAreaInsetsOverride', { insets: SAFE });
        await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
        await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
        await send('Page.addScriptToEvaluateOnNewDocument', { source: CLOCK });
        // Pas de curseur clignotant : son clignotement suit l'horloge réelle, pas l'horloge virtuelle.
        await send('Page.addScriptToEvaluateOnNewDocument', { source: `addEventListener('DOMContentLoaded', () => { const s = document.createElement('style'); s.textContent = 'textarea, input { caret-color: transparent !important; }'; document.head.append(s); for (const e of document.querySelectorAll('textarea, input')) { e.spellcheck = false; e.setAttribute('autocorrect', 'off'); } });` });
        await send('Page.navigate', { url: `http://localhost:${PORT}/dev-login` });

        // --- une image : avance l'horloge, libère le modèle si c'est l'heure, capture.
        let vt = 0, recording = false;
        const releases = [];
        let pollTick = 0;
        const frame = async () => {
            vt += 1000 / FPS;
            if (++pollTick % 4 === 0) {
                const n = Number(await fetch(`http://127.0.0.1:${MODEL_PORT}/pending`).then(r => r.text()).catch(() => '0'));
                while (releases.filter(r => !r.done).length < n) releases.push({ at: vt + 1100, done: false });
            }
            for (const r of releases) if (!r.done && vt >= r.at) { r.done = true; await fetch(`http://127.0.0.1:${MODEL_PORT}/release`); await sleep(40); }
            await js('window.__vtStep && window.__vtStep(1000 / 60)');
            if (!recording) { await sleep(5); return; }
            const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 96, optimizeForSpeed: false });
            fs.writeFileSync(path.join(frames, `f${String(frameNo++).padStart(5, '0')}.jpg`), Buffer.from(shot.data, 'base64'));
            if (frameNo % 300 === 0) console.log('image', frameNo);
        };
        const wait = async sec => { const n = Math.round(sec * FPS); for (let i = 0; i < n; i++) await frame(); };
        const until = async (expr, max = 20) => { for (let i = 0; i < max * FPS; i++) { if (await js(expr)) return; await frame(); } throw new Error('Délai dépassé : ' + expr); };
        const marks = {};
        const mark = name => { marks[name] = +(frameNo / FPS).toFixed(3); console.log(name.padEnd(14), marks[name]); };
        const center = sel => js(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        const tap = async sel => {
            const { x, y } = await center(sel);
            await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
            await frame(); await frame();
            await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            await frame();
        };
        const type = async text => {
            for (const ch of text) { await send('Input.insertText', { text: ch }); await wait(/[ ,]/.test(ch) ? 0.09 : 0.05 + ((ch.charCodeAt(0) * 7) % 5) / 100); }
        };
        const lastGlyphText = `(() => { const m = [...document.querySelectorAll('#thread-inner .msg.glyph .text')].pop(); return m ? m.innerText : ''; })()`;
        const say = async (text, label) => {
            await tap('#input'); await wait(0.3);
            mark(label + ':type'); await type(text); await wait(0.35);
            await tap('#send-btn'); mark(label + ':sent');
            await js('document.activeElement && document.activeElement.blur()');
        };

        // Chargement (non filmé), en temps virtuel lui aussi.
        for (let i = 0; i < 600 && !(await js(`document.getElementById('app')?.dataset.view === 'main' && document.querySelectorAll('#thread-inner .msg').length >= 2`)); i++) { await frame(); await sleep(15); }
        const check = await js(`[getComputedStyle(document.querySelector('.topbar')).paddingTop, getComputedStyle(document.querySelector('.dock')).paddingBottom].join(' / ')`);
        console.log('zones sûres appliquées (topbar / dock) :', check);
        await wait(1.5);
        recording = true;
        await wait(1.0);

        // --- Nova : les mails
        await say('Triez mes mails non lus et résumez-les', 'mails');
        await until(`${lastGlyphText}.includes('12 mails')`); mark('mails:answer');
        await wait(2.8);
        await say('Oui, répondez-lui que jeudi 14 h me convient', 'reply');
        await until(`!document.getElementById('confirm').hidden`); mark('reply:card');
        await wait(2.6);
        await tap('#confirm .btn-primary'); mark('reply:ok');
        await until(`${lastGlyphText}.includes('envoyé')`); mark('reply:done');
        await wait(2.0);
        // --- Nova : l'agenda
        await say('Oui, ajoutez-le à mon agenda', 'agenda');
        await until(`!document.getElementById('confirm').hidden && !document.getElementById('confirm').classList.contains('leaving') && document.getElementById('confirm').innerText.includes('événement')`); mark('agenda:card');
        await wait(2.4);
        await tap('#confirm .btn-primary'); mark('agenda:ok');
        await until(`${lastGlyphText}.includes('rappelle')`); mark('agenda:done');
        await wait(2.0);
        // --- Tous les Glyphes
        await tap('#menu-btn'); mark('drawer:open');
        await wait(2.8);
        await js(`[...document.querySelectorAll('#glyph-list .row')].find(r => r.querySelector('strong').textContent === 'Jade').id = 'demo-jade'`);
        await tap('#demo-jade'); mark('jade:open');
        await wait(1.7);
        await say('Chaque lundi à 8 h, faites-moi une veille sur nos concurrents', 'veille');
        await until(`${lastGlyphText}.includes('programmé')`); mark('veille:done');
        await wait(2.6);
        mark('end');
        recording = false;
        ws.close();
        const clock = await (async () => { const d = new Date(); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); })();
        const enc = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', path.join(frames, 'f%05d.jpg'),
            '-c:v', 'libx264', '-pix_fmt', 'yuv444p', '-crf', '4', '-preset', 'slow', OUT], { stdio: 'inherit' });
        if (enc.status) throw new Error('ffmpeg a échoué');
        fs.writeFileSync(path.join(__dirname, 'demo-phone.json'), JSON.stringify({ clock, size: [W, H], safe: SAFE, dpr: DPR, frames: frameNo, marks }, null, 2));
        console.log('OK', OUT, frameNo, 'images');
    } finally {
        browser.kill(); server.kill();
        fs.rmSync(frames, { recursive: true, force: true });
        try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
    }
}
main().catch(e => { console.error(e); process.exit(1); });
