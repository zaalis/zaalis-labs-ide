// @ts-check
'use strict';

// Version and doctor.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const platformRuntime = require('../../runtime/platform-runtime');

const { APP_DIR, APP_VERSION, app } = require('./environment');
const { detectCli, resolveBase } = require('./file-routes');
const { ENGINE_DIR, detectEngineVariant, findExeRecursive } = require('./gguf-engine');

// GET /api/version -> { version }
app.get('/api/version', (req, res) => res.json({ version: APP_VERSION }));

// GET /api/doctor?root=...  -> environment diagnostics (never exposes API keys)
app.get('/api/doctor', async (req, res) => {
  try {
    const base = req.query.root ? resolveBase(req.query.root) : null;
    const [npm, git, rg] = await Promise.all([detectCli('npm'), detectCli('git'), detectCli('rg')]);

    let ollama = { reachable: false, models: 0 };
    try {
      const url = String(req.query.ollama || 'http://127.0.0.1:11434').replace(/\/+$/, '');
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 1500);
      const r = await fetch(`${url}/api/tags`, { signal: ctrl.signal });
      clearTimeout(t);
      if (r.ok) { const d = await r.json().catch(() => ({})); ollama = { reachable: true, models: (d.models || []).length }; }
    } catch { /* already stopped */ }

    let gguf = { variant: '', installed: false };
    try { const v = detectEngineVariant(); gguf = { variant: v, installed: !!findExeRecursive(path.join(ENGINE_DIR, v), platformRuntime.engineBinary()) }; } catch { /* the graphics card cannot be read: shown as unknown */ }

    const installerPaths = [
      path.join(APP_DIR, 'native', 'installer', 'zaalis-setup.exe'),
      path.join(process.cwd(), 'native', 'installer', 'zaalis-setup.exe'),
    ];
    const installer = installerPaths.some((p) => { try { return fs.existsSync(p); } catch { return false; } });

    let scripts = [];
    try { const pj = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf-8')); scripts = Object.keys(pj.scripts || {}); } catch { /* not valid JSON: the fallback applies */ }

    let projectGit = null;
    if (base && git.available) {
      projectGit = await new Promise((resolve) => {
        execFile('git', ['-C', base, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 8000, windowsHide: true },
          (e, so) => resolve(e ? null : String(so || '').trim()));
      });
    }

    res.json({
      version: APP_VERSION,
      node: process.version,
      npm, git, rg, ollama, gguf, installer,
      scripts, projectGit,
      platform: process.platform,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
