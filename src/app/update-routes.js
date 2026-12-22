// @ts-check
'use strict';

// Auto-update: version check, verified download, silent install.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const platformRuntime = require('../runtime/platform-runtime');

const REPOSITORY = 'zaalis/zaalis-labs-ide';
const RELEASES_API = `https://api.github.com/repos/${REPOSITORY}/releases`;
const API_HEADERS = { 'User-Agent': 'zaalis-ide-updater', Accept: 'application/vnd.github.v3+json' };

function parseVersionTag(tag) {
  const match = String(tag || '').trim().match(/v?(\d+)\.(\d+)\.(\d+)/i);
  if (!match) return null;
  return match.slice(1).map(n => parseInt(n, 10));
}

function compareVersionTags(a, b) {
  const va = parseVersionTag(a);
  const vb = parseVersionTag(b);
  if (!va || !vb) return String(a || '').toLowerCase().localeCompare(String(b || '').toLowerCase());
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] - vb[i];
  }
  return 0;
}

const refuse = (message, status = 400) => Object.assign(new Error(message), { status });

// The caller only names a release file. Its fingerprint comes from GitHub's
// API, and a file without one is never launched.
async function officialAsset(raw, fetchImpl = fetch) {
  let url;
  try { url = new URL(String(raw || '')); } catch { throw refuse('URL de mise a jour non autorisee.'); }
  const match = url.origin === 'https://github.com' && url.pathname.match(new RegExp(`^/${REPOSITORY}/releases/download/([^/]+)/([^/]+)$`));
  if (!match) throw refuse('URL de mise a jour non autorisee.');
  const response = await fetchImpl(`${RELEASES_API}/tags/${match[1]}`, { headers: API_HEADERS });
  if (!response.ok) throw refuse(`Empreinte de la mise à jour introuvable (GitHub ${response.status}).`, 502);
  const name = decodeURIComponent(match[2]);
  const asset = ((await response.json()).assets || []).find((item) => item.name === name);
  const digest = String(asset?.digest || '').match(/^sha256:([0-9a-f]{64})$/i);
  if (!digest) throw refuse('Cette version ne publie pas d’empreinte SHA-256 : mise à jour refusée.', 409);
  return { name, sha256: digest[1].toLowerCase() };
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex')));
  });
}

// Plain https with manual redirects (most compatible with pkg).
function downloadFile(url, dest, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 10) return reject(new Error('Trop de redirections.'));
    https.get(url, { headers: { 'User-Agent': 'zaalis-updater' } }, (response) => {
      if ([301, 302, 307, 308].includes(response.statusCode)) {
        response.resume();
        return resolve(downloadFile(new URL(response.headers.location, url).href, dest, onProgress, redirects + 1));
      }
      if (response.statusCode !== 200) { response.resume(); return reject(new Error('Téléchargement refusé (' + response.statusCode + ').')); }
      const total = Number(response.headers['content-length']) || 0;
      let received = 0;
      const file = fs.createWriteStream(dest);
      response.on('data', (chunk) => { received += chunk.length; if (total) onProgress(Math.round((received / total) * 100)); });
      response.on('aborted', () => file.destroy(new Error('Téléchargement interrompu.')));
      file.on('error', reject);
      file.on('close', () => resolve());
      response.pipe(file);
    }).on('error', reject);
  });
}

// `fetchImpl`, `download` and `updateDir` are replaced by the tests.
function register(app, { appDir, dataDir, version, stopEngine, fetchImpl = fetch, download = downloadFile, updateDir = '' }) {
  app.get('/api/check-update', async (req, res) => {
    try {
      const ghRes = await fetchImpl(`${RELEASES_API}/latest`, { headers: API_HEADERS });
      if (!ghRes.ok) return res.status(502).json({ error: 'GitHub API error ' + ghRes.status });
      const release = await ghRes.json();
      const asset = (release.assets || []).find(a => platformRuntime.updateAsset(a.name));
      const latestVersion = release.tag_name || null;
      const updateAvailable = latestVersion ? compareVersionTags(latestVersion, version) > 0 : false;
      // We already installed this exact tag, yet we still report an older version:
      // the published zaalis-setup.exe was built from a different version than the
      // tag claims. Without saying so, the app just re-offers the same update
      // forever and the update looks broken when it actually succeeded.
      res.json({
        tag_name: latestVersion,
        name: release.name || latestVersion || null,
        currentVersion: version,
        updateAvailable,
        tagMismatch: updateAvailable && !!latestVersion && readLastUpdateTag() === latestVersion,
        downloadUrl: asset ? asset.browser_download_url : null
      });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  let downloadProgress = 0;
  let downloadError = '';
  let downloadedInstallerPath = null;
  let expectedSha256 = '';
  let pendingUpdateTag = null;

  // Remember which release tag we last installed, so /api/check-update can tell a
  // genuine new version from a tag whose asset was built at another version.
  const LAST_UPDATE_TAG_FILE = path.join(dataDir, 'last-update-tag');
  function tagFromUpdateUrl(raw) {
    const m = String(raw || '').match(/\/releases\/download\/([^/]+)\//);
    return m ? decodeURIComponent(m[1]) : null;
  }
  function readLastUpdateTag() {
    try { return fs.readFileSync(LAST_UPDATE_TAG_FILE, 'utf8').trim() || null; } catch { return null; }
  }

  app.post('/api/update/download', async (req, res) => {
    try {
      const url = req.body.url;
      if (!url) return res.status(400).json({ error: 'Missing URL' });
      const asset = await officialAsset(url, fetchImpl);
      pendingUpdateTag = tagFromUpdateUrl(url);
      const downloadsDir = path.join(os.homedir(), 'Downloads');
      const dest = path.join(updateDir || (fs.existsSync(downloadsDir) ? downloadsDir : os.tmpdir()), 'zaalis-update' + platformRuntime.updateExtension(url));
      downloadProgress = 0; downloadError = ''; downloadedInstallerPath = null; expectedSha256 = asset.sha256;
      try { fs.unlinkSync(dest); } catch { /* first download */ }
      download(url, dest, (percent) => { downloadProgress = Math.min(99, percent); }).then(async () => {
        if (await sha256File(dest) !== asset.sha256) throw new Error('Le fichier téléchargé ne correspond pas à l’empreinte SHA-256 publiée. Il a été supprimé.');
        downloadedInstallerPath = dest;
        downloadProgress = 100;
      }).catch(async (error) => {
        // Deleted before the failure is announced: a retry writes the same file.
        await fs.promises.rm(dest, { force: true }).catch(() => { /* still open: the next download replaces it */ });
        downloadError = error.message; downloadProgress = -1;
      });
      res.json({ success: true, dest });
    } catch (err) {
      downloadProgress = -1; downloadError = err.message;
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.get('/api/update/progress', (req, res) => {
    res.json({ progress: downloadProgress, dest: downloadedInstallerPath, error: downloadError || undefined });
  });

  // Silent in-place update: replace every installed file and bring the IDE back
  // up, without a single wizard page — the way a desktop app is expected to
  // update itself. The installer already does the hard part (it reinstalls over
  // {app} with `ignoreversion`); we only drive it with /VERYSILENT.
  app.post('/api/update/install', async (req, res) => {
    try {
      // The file sat in the Downloads folder since it was checked: check again.
      if (!downloadedInstallerPath || !fs.existsSync(downloadedInstallerPath)) return res.status(409).json({ error: 'Téléchargez la mise à jour avant de l’installer.' });
      if (await sha256File(downloadedInstallerPath) !== expectedSha256) {
        downloadedInstallerPath = null; downloadProgress = 0;
        return res.status(409).json({ error: 'Le fichier de mise à jour a changé depuis sa vérification. Relancez le téléchargement.' });
      }
      if (process.platform !== 'win32') {
        const result = platformRuntime.installPosixUpdate(downloadedInstallerPath, appDir);
        if (pendingUpdateTag) fs.writeFileSync(LAST_UPDATE_TAG_FILE, pendingUpdateTag, 'utf8');
        res.json(result);
        if (result.silent) setTimeout(() => { try { stopEngine(); } catch { /* already stopped */ } process.exit(0); }, 600);
        return;
      }
      const installerPath = downloadedInstallerPath;

      // The update can't be driven from here: the installer has to overwrite
      // zaalis-server.exe, which is *this* process. So we hand the job to a
      // detached script that outlives us.
      //
      // The script kills the zaalis processes itself instead of letting the
      // installer do it: installer.iss runs `taskkill /F /T`, and /T walks the
      // process tree — this script is spawned from zaalis-server.exe, so it
      // would be killed along with its parent, mid-update.
      const appExe = path.join(appDir, 'zaalis.exe');
      // Setup writes its own install log here. Nothing reads it at runtime, but
      // it is the only trace left if a silent update goes wrong (the UI is gone
      // by then), so it is what to look at when diagnosing a failed update.
      const updateLog = path.join(os.tmpdir(), 'zaalis-update.log');
      const scriptPath = path.join(os.tmpdir(), 'zaalis-update-runner.bat');
      const vbsPath = path.join(os.tmpdir(), 'zaalis-update-runner.vbs');
      const script = [
        '@echo off',
        'rem Generated by zaalis IDE to install an update. Deletes itself when done.',
        // Let the HTTP response reach the UI before the app goes down.
        'ping -n 2 127.0.0.1 >nul',
        'taskkill /F /IM zaalis.exe >nul 2>nul',
        'taskkill /F /IM zaalis-server.exe >nul 2>nul',
        // zaalis-agentd.exe keeps a lock on its own file, and installer.iss does
        // not close it — without this the silent install fails to overwrite it.
        'taskkill /F /IM zaalis-agentd.exe >nul 2>nul',
        // Give Windows time to release the file handles on the exes.
        'ping -n 4 127.0.0.1 >nul',
        // `start /wait` matters: Setup can hand control back before it is done
        // copying (it re-launches a copy of itself). Without waiting we would
        // relaunch the IDE mid-install, and Setup would kill it right after.
        `start /wait "" "${installerPath}" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG="${updateLog}"`,
        'if not "%ERRORLEVEL%"=="0" goto fallback',
        fs.existsSync(appExe) ? `start "" "${appExe}"` : 'rem no GUI shell installed to relaunch',
        'goto done',
        ':fallback',
        // Silent install refused (SmartScreen, antivirus, a leftover lock...).
        // Open the normal wizard so the user is never stranded with a closed app
        // that was never updated. Its own [Run] entry offers to relaunch.
        `start "" "${installerPath}"`,
        ':done',
        `del "${vbsPath}"`,
        'del "%~f0"',
        ''
      ].join('\r\n');

      fs.writeFileSync(scriptPath, script, 'ascii');

      // Record the tag we are installing. If the next check still offers it, the
      // published asset does not match its tag (see /api/check-update).
      try {
        if (pendingUpdateTag) fs.writeFileSync(LAST_UPDATE_TAG_FILE, pendingUpdateTag, 'utf8');
      } catch { /* only used to explain a mislabelled release */ }

      // Launching that script needs two things at once, and cmd.exe cannot give
      // both:
      //   - it must outlive this server (it is about to kill us), which needs
      //     `detached`;
      //   - it must stay invisible — but Windows IGNORES CREATE_NO_WINDOW when
      //     DETACHED_PROCESS is set, so cmd.exe would run with no console and
      //     every console command inside (ping, taskkill) would allocate its own
      //     VISIBLE window. That is what opened a burst of terminals.
      //
      // WScript.Shell.Run with window style 0 gives the script a real console
      // that is merely hidden, which its children inherit. Detached wscript.exe
      // then survives our death. Verified: silent AND surviving.
      fs.writeFileSync(vbsPath,
        `CreateObject("WScript.Shell").Run "cmd /c ""${scriptPath}""", 0, False\r\n`, 'ascii');

      const child = spawn('wscript.exe', ['//B', '//Nologo', vbsPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref();

      res.json({ success: true, installerPath, silent: true, log: updateLog });

      // Shut ourselves down cleanly so the GGUF engine stops with us. Closing the
      // GUI shell is left to the script: it kills zaalis.exe a moment later, and
      // doing it here too would only add a second, redundant taskkill.
      setTimeout(() => {
        try { stopEngine(); } catch { /* already stopped */ }
        process.exit(0);
      }, 600);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}

module.exports = { register, officialAsset, sha256File, compareVersionTags };
