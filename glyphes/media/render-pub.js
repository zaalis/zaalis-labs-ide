#!/usr/bin/env node
'use strict';
// Rend glyphes/media/pub.html (publicité 1920×1080, 60 i/s) image par image dans
// un Edge/Chrome headless (protocole DevTools, aucune dépendance) puis encode en MP4.
//   node glyphes/media/render-pub.js [sortie.mp4]
//   node glyphes/media/render-pub.js --stills 2.5,12,22 [dossier]   (captures de contrôle)
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');

const W = 1920, H = 1080, FPS = 60, SCALE = Number(process.env.PUB_SCALE || 2);   // mise en page 1920×1080, rendu 3840×2160 (4K UHD)
const args = process.argv.slice(2);
const stillsIdx = args.indexOf('--stills');
const stills = stillsIdx >= 0 ? args[stillsIdx + 1].split(',').map(Number) : null;
const outArg = stills ? args[stillsIdx + 2] : args[0];
const out = path.resolve(outArg || (stills ? path.join(os.tmpdir(), 'glyphes-pub-stills') : path.join(__dirname, 'glyphes-pub.mp4')));
const browsers = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
].filter(p => fs.existsSync(p));
if (!browsers.length) throw new Error('Edge ou Chrome introuvable.');
const frames = stills ? out : fs.mkdtempSync(path.join(os.tmpdir(), 'glyphes-pub-frames-'));
fs.mkdirSync(frames, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'glyphes-pub-profile-'));
const port = 9300 + Math.floor(Math.random() * 500);
// Enregistrement de la vraie app (record-demo.js) -> images à 60 i/s pour l'écran du téléphone.
const demo = JSON.parse(fs.readFileSync(path.join(__dirname, 'demo-phone.json'), 'utf8'));
const phoneFrames = fs.mkdtempSync(path.join(os.tmpdir(), 'glyphes-pub-phone-'));
const cut = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', path.join(__dirname, 'demo-phone.mp4'), '-q:v', '1', '-qmin', '1', path.join(phoneFrames, 'p%05d.jpg')], { stdio: 'inherit' });
if (cut.status !== 0) throw new Error('Découpage de demo-phone.mp4 impossible.');
let DURATION_POSTER = 0;
const fileUrl = p => 'file:///' + p.replace(/\\/g, '/');

async function main() {
    const browser = spawn(browsers[0], [`--remote-debugging-port=${port}`, '--headless=new', `--user-data-dir=${profile}`,
        '--allow-file-access-from-files', '--hide-scrollbars', '--enable-gpu', '--use-angle=d3d11', '--enable-gpu-rasterization', '--ignore-gpu-blocklist', `--window-size=${W},${H}`, 'about:blank'], { stdio: 'ignore' });
    try {
        let targets;
        for (let i = 0; i < 50 && !targets; i++) {
            await new Promise(r => setTimeout(r, 200));
            targets = await fetch(`http://127.0.0.1:${port}/json`).then(r => r.json()).catch(() => null);
        }
        const page = targets.find(t => t.type === 'page');
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
        let id = 0; const pending = new Map();
        ws.onmessage = event => {
            const msg = JSON.parse(event.data);
            if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); }
        };
        const send = (method, params = {}) => new Promise((resolve, reject) => { const n = ++id; pending.set(n, { resolve, reject }); ws.send(JSON.stringify({ id: n, method, params })); });
        const evaluate = async expression => {
            const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
            if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
            return r.result.value;
        };
        await send('Page.enable');
        await send('Runtime.enable');
        await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: Number(process.env.PUB_DSF || 1), mobile: false });
        await send('Page.navigate', { url: fileUrl(path.join(__dirname, 'pub.html')) + '?frames=' + encodeURIComponent(fileUrl(phoneFrames)) + '&demo=' + encodeURIComponent(JSON.stringify(demo)) });
        let total = 0;
        for (let i = 0; i < 60 && !total; i++) { await new Promise(r => setTimeout(r, 250)); total = await evaluate('window.TOTAL_FRAMES || 0').catch(() => 0); }
        if (!total) throw new Error('Page de la pub non chargée.');
        console.log("total", total, "frames");
        DURATION_POSTER = (total - 130) / FPS;
        const shoot = async file => {
            const shot = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: W, height: H, scale: SCALE } });
            fs.writeFileSync(path.join(frames, file), Buffer.from(shot.data, 'base64'));
        };
        if (stills) {
            for (const t of [...stills].sort((a, b) => a - b)) {
                const s0 = Date.now(); await evaluate(`renderFrame(${Math.round(t * FPS)})`); console.log("still", t, Date.now() - s0, "ms");
                await shoot(`t${String(t).replace('.', '_')}.png`);
                console.log("shot", Date.now() - s0, "ms");
            }
        } else {
            const started = Date.now();
            for (let i = 0; i < total; i++) {
                await evaluate(`renderFrame(${i})`);
                await shoot(`f${String(i).padStart(5, '0')}.png`);
                if (i % 120 === 0) process.stdout.write(`image ${i}/${total} · ${Math.round((Date.now() - started) / 1000)} s\n`);
            }
        }
        ws.close();
    } finally { browser.kill(); fs.rmSync(phoneFrames, { recursive: true, force: true }); }
    if (stills) { console.log('OK', frames); return; }
    const enc = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', path.join(frames, 'f%05d.png'),
        '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,noise=c0s=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level:v', '5.2', '-crf', '10', '-maxrate', '200M', '-bufsize', '300M', '-preset', 'slow', '-tune', 'film', '-g', '60', '-bf', '2', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-movflags', '+faststart', out], { stdio: 'inherit' });
    if (enc.status !== 0) throw new Error('ffmpeg a échoué.');
    fs.copyFileSync(path.join(frames, `f${String(Math.round(DURATION_POSTER * FPS)).padStart(5, '0')}.png`), out.replace(/\.mp4$/, '.png'));
    fs.rmSync(frames, { recursive: true, force: true });
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
    console.log('OK', out);
}
main().catch(error => { console.error(error); process.exit(1); });
