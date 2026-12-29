'use strict';
// Render real benchmark frames using the IDE renderer in an isolated Electron window.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const base = path.resolve(__dirname, '..');
const out = path.join(base, 'docs/hre-evidence');
app.setPath('userData', path.join(base, '.tmp/hre-electron'));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 680, height: 1500, enableLargerThanScreen: true, useContentSize: true,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const file = path.join(base, '.tmp/hre-preview.html');
  fs.writeFileSync(file, '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="../interface/timeline.css"><style>body{margin:28px;background:#12161c;color:#e4e9ef;font:14px system-ui}h1{font-size:20px}</style><h1>HRE · Hydrogène</h1><main></main><script src="../interface/script/hre.js"></script>');
  await win.loadFile(file);
  win.webContents.setZoomFactor(0.8);
  await win.webContents.executeJavaScript('document.body.style.width="610px"');
  const frames = JSON.parse(fs.readFileSync(path.join(out, 'calculations.json'))).filter(t => t.result.plot && !t.repeat)
    .map(t => ({id:t.id, name:t.name, phase:'done', checks:t.result.checks, plot:t.result.plot, sha256:t.sha256}));
  const height = await win.webContents.executeJavaScript('for(const e of ' + JSON.stringify(frames) +
    ') document.querySelector("main").append(HrePreview(e,false)); document.querySelector("main").getBoundingClientRect().bottom+28');
  if (height > 1220) throw Error('Aperçu tronqué');
  await new Promise(resolve => setTimeout(resolve, 600));
  const capture = await win.webContents.capturePage({x:0,y:0,width:534,height:Math.ceil(height*0.8)}, {stayHidden:true, stayAwake:true});
  if (capture.isEmpty()) throw Error('Capture vide');
  fs.writeFileSync(path.join(out, 'preview.png'), capture.toPNG());
  app.quit();
}).catch(e => { console.error(e); app.exit(1); });
