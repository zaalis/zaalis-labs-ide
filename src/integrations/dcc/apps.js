'use strict';

// Where Maya and Houdini are on this computer, and how the bridge is declared
// to them. Nothing here assumes a version or a drive: both are read from the
// system each time.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
const isFile = (target) => { try { return fs.statSync(target).isFile(); } catch { return false; } };
const entries = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
function variable(env, name) {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((entry) => entry.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}
const registry = (args) => new Promise((resolve) => {
  if (!windows) return resolve('');
  execFile('reg', ['query', ...args], { windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error ? '' : String(stdout)));
});
// `reg` writes in the console's own alphabet: « Zoé » arrives as « Zo\ufffd ». The
// folder is then looked up on the disk, where its real name is.
function realPath(raw) {
  if (!raw.includes('\ufffd')) return raw;
  const [first, ...rest] = raw.split(/[\\/]/);
  let at = first + path.sep;
  for (const part of rest.filter(Boolean)) {
    if (!part.includes('\ufffd')) { at = path.join(at, part); continue; }
    const like = new RegExp(`^${part.split('\ufffd').map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.')}$`, 'i');
    const names = entries(at).filter((name) => like.test(name.normalize('NFC')));
    if (names.length !== 1) return raw;
    at = path.join(at, names[0]);
  }
  return at;
}
// Starts a program for the user, and says when it could not be started.
const launch = (exe, env) => new Promise((resolve, reject) => {
  const child = spawn(exe, [], { detached: true, stdio: 'ignore', cwd: path.dirname(exe), env });
  child.once('error', (error) => reject(Object.assign(new Error(`${path.basename(exe)} n’a pas pu démarrer (${error.code || error.message}).`), { status: 500, code: 'launch-failed' })));
  child.once('spawn', () => { child.unref(); resolve(); });
});
// Every file of a folder the IDE ships, at any depth (the bridges bundle
// third-party tools in sub-folders).
function tree(dir, base = '') {
  const found = [];
  let names = [];
  try { names = fs.readdirSync(path.join(dir, base), { withFileTypes: true }); } catch { /* missing or unreadable: skipped */ }
  for (const entry of names) {
    if (entry.name === '__pycache__') continue;
    const relative = path.join(base, entry.name);
    if (entry.isDirectory()) found.push(...tree(dir, relative));
    else found.push(relative);
  }
  return found;
}
const newestFirst = (a, b) => b.version.localeCompare(a.version, undefined, { numeric: true });

function unique(found) {
  const seen = new Map();
  for (const item of found) if (isFile(item.exe) && !seen.has(item.version)) seen.set(item.version, item);
  return [...seen.values()].sort(newestFirst);
}

// The real Documents folder, which may have been moved (OneDrive, other drive).
async function documents(env, query) {
  if (variable(env, 'ZAALIS_DOCUMENTS')) return variable(env, 'ZAALIS_DOCUMENTS');
  if (windows) {
    const out = await query(['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', '/v', 'Personal']);
    const raw = /Personal\s+REG_(?:EXPAND_)?SZ\s+(.+)/.exec(out)?.[1]?.trim();
    if (raw) return realPath(raw.replace(/%([^%]+)%/g, (all, name) => variable(env, name) || all));
  }
  return path.join(os.homedir(), 'Documents');
}

const maya = {
  id: 'maya',
  label: 'Maya',
  async installations(env, query = registry) {
    const found = [];
    const add = (version, root) => found.push({ version, root, exe: windows ? path.join(root, 'bin', 'maya.exe') : mac ? path.join(root, 'Maya.app', 'Contents', 'bin', 'maya') : path.join(root, 'bin', 'maya') });
    if (windows) {
      const out = await query(['HKLM\\SOFTWARE\\Autodesk\\Maya', '/s', '/v', 'MAYA_INSTALL_LOCATION']);
      let version = '';
      for (const line of out.split(/\r?\n/)) {
        const key = /\\Maya\\(\d{4}(?:\.\d+)?)\\Setup\\InstallPath/i.exec(line);
        if (key) { version = key[1]; continue; }
        const value = /MAYA_INSTALL_LOCATION\s+REG_SZ\s+(.+)/.exec(line);
        if (value && version) add(version, realPath(value[1].trim().replace(/[\\/]+$/, '')));
      }
      const base = path.join(variable(env, 'ProgramFiles') || 'C:\\Program Files', 'Autodesk');
      for (const name of entries(base)) { const match = /^Maya(\d{4})$/.exec(name); if (match) add(match[1], path.join(base, name)); }
    } else {
      const base = mac ? '/Applications/Autodesk' : '/usr/autodesk';
      for (const name of entries(base)) { const match = /^maya(\d{4})/i.exec(name); if (match) add(match[1], path.join(base, name)); }
    }
    return unique(found);
  },
  processes: windows ? ['maya.exe'] : ['maya', 'Maya'],
  async userRoot(env, query = registry) {
    if (variable(env, 'MAYA_APP_DIR')) return variable(env, 'MAYA_APP_DIR');
    if (windows) return path.join(await documents(env, query), 'maya');
    if (mac) return path.join(os.homedir(), 'Library', 'Preferences', 'Autodesk', 'maya');
    return path.join(os.homedir(), 'maya');
  },
  // Payload layout inside ~/.zaalis/dcc/maya, from the folders the IDE ships.
  payload(source, common) {
    const pkg = path.join('scripts', 'zaalis_maya_bridge');
    return [
      [path.join(source, 'scripts', 'userSetup.py'), path.join('scripts', 'userSetup.py')],
      ...tree(path.join(source, 'zaalis_maya_bridge')).map((f) => [path.join(source, 'zaalis_maya_bridge', f), path.join(pkg, f)]),
      ...['core.py', 'jobs.py'].map((f) => [path.join(common, f), path.join(pkg, f)]),
    ];
  },
  // One module file serves every Maya version of the user.
  async registrations(root, installs, env, query) {
    return [{
      file: path.join(await maya.userRoot(env, query), 'modules', 'zaalisMayaBridge.mod'),
      content: `+ zaalisMayaBridge 1.0.0 ${root.replace(/\\/g, '/')}\nscripts: scripts\n`,
    }];
  },
  async legacy() { return []; },
};

const houdini = {
  id: 'houdini',
  label: 'Houdini',
  async installations(env, query = registry) {
    const found = [];
    const add = (version, root) => found.push({ version, root, exe: path.join(root, 'bin', windows ? 'houdini.exe' : 'houdini') });
    if (windows) {
      // Values such as "22.0.0.429  REG_SZ  D:\Houdini 22.0.429\".
      const out = await query(['HKLM\\SOFTWARE\\Side Effects Software\\Houdini']);
      for (const line of out.split(/\r?\n/)) {
        const match = /^\s*(\d+\.\d+)\.0\.(\d+)\s+REG_SZ\s+(.+)$/.exec(line);
        if (match) add(`${match[1]}.${match[2]}`, realPath(match[3].trim().replace(/[\\/]+$/, '')));
      }
      const base = path.join(variable(env, 'ProgramFiles') || 'C:\\Program Files', 'Side Effects Software');
      for (const name of entries(base)) { const match = /^Houdini (\d+\.\d+\.\d+)$/.exec(name); if (match) add(match[1], path.join(base, name)); }
    } else if (mac) {
      for (const name of entries('/Applications/Houdini')) {
        const match = /^Houdini(\d+\.\d+\.\d+)$/.exec(name);
        if (match) add(match[1], path.join('/Applications/Houdini', name, 'Frameworks', 'Houdini.framework', 'Versions', 'Current', 'Resources'));
      }
    } else {
      for (const name of entries('/opt')) { const match = /^hfs(\d+\.\d+\.\d+)$/.exec(name); if (match) add(match[1], path.join('/opt', name)); }
    }
    return unique(found);
  },
  processes: windows ? ['houdini.exe', 'houdinifx.exe', 'happrentice.exe', 'hindie.exe', 'houdinicore.exe'] : ['houdini', 'houdinifx', 'happrentice', 'hindie', 'houdinicore'],
  async prefs(version, env, query = registry) {
    const short = version.split('.').slice(0, 2).join('.');
    const custom = variable(env, 'HOUDINI_USER_PREF_DIR');
    if (custom && custom.includes('__HVER__')) return custom.replace('__HVER__', short);
    if (windows) return path.join(await documents(env, query), `houdini${short}`);
    if (mac) return path.join(os.homedir(), 'Library', 'Preferences', 'houdini', short);
    return path.join(os.homedir(), `houdini${short}`);
  },
  payload(source, common) {
    const pkg = path.join('scripts', 'python', 'zaalis_houdini_bridge');
    const ui = entries(source).filter((f) => /^python3\.\d+libs$/.test(f)).map((f) => [path.join(source, f, 'uiready.py'), path.join(f, 'uiready.py')]);
    return [
      ...ui,
      ...tree(path.join(source, pkg)).map((f) => [path.join(source, pkg, f), path.join(pkg, f)]),
      ...['core.py', 'jobs.py'].map((f) => [path.join(common, f), path.join(pkg, f)]),
    ];
  },
  // One package file per installed major.minor version.
  async registrations(root, installs, env, query) {
    const content = JSON.stringify({ env: [{ ZAALIS_HOUDINI_ROOT: root.replace(/\\/g, '/') }], path: '$ZAALIS_HOUDINI_ROOT' }, null, 2) + '\n';
    const files = new Set();
    for (const install of installs) files.add(path.join(await houdini.prefs(install.version, env, query), 'packages', 'zaalis_houdini.json'));
    return [...files].map((file) => ({ file, content }));
  },
  // The earlier stand-alone "houdini-mcp" package listens on 9877, the port of
  // the Blender bridge: it is set aside (renamed, not deleted) at install time.
  async legacy(installs, env, query) {
    const found = new Set();
    for (const install of installs) {
      const file = path.join(await houdini.prefs(install.version, env, query), 'packages', 'houdini_mcp.json');
      try { if (/"HOUDINI_MCP_PORT"\s*:\s*"9877"/.test(fs.readFileSync(file, 'utf8'))) found.add(file); } catch { /* missing or unreadable: skipped */ }
    }
    return [...found];
  },
};

module.exports = { maya, houdini, documents, registry, realPath, launch };
