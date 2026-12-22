// @ts-check
'use strict';

// Which files of the project go to the Mac, and what they hold.
//
// Git gives the list: tracked files and new ones it does not ignore, with
// the changes not committed yet. Credentials stay here, a link that leaves
// the project is refused, and what Windows changed is put back: LF line
// endings where Git stores LF, and the right to execute scripts.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { secretName, secretContent } = require('../app/secret-scan');
const { MacError } = require('./errors');

const CREDENTIALS = /\.(key|cer|crt|der|p7b|p8|mobileprovision|provisionprofile|jks|ppk|ovpn|kdbx|asc|gpg)$|(^|\/)\.(ssh|aws|gnupg)\//i;
// Never sent, even when the project forgot to ignore them.
const OWN = /^(dist-mac|\.zaalis)(\/|$)/i;
const CACHES = /(^|\/)(node_modules|DerivedData|\.gradle|\.dart_tool|target)\//;
const WINDOWS_SCRIPT = /\.(bat|cmd|ps1|psm1|reg)$/i;
const SCRIPT = /\.(sh|bash|zsh|command)$|(^|\/)(gradlew|configure)$/i;
const IN_MEMORY = 8 * 1024 * 1024;

function git(cwd, args, { env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env, windowsHide: true, timeout: 60000, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer' }, (error, stdout, stderr) => {
      if (!error) resolve(stdout.toString('utf8'));
      else reject(error.code === 'ENOENT' ? new MacError('git_missing') : Object.assign(new Error(String(stderr).trim().slice(0, 300) || error.message), { git: true }));
    });
  });
}

const inside = (root, target) => { const relative = path.relative(root, target); return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)); };
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// Runs `work` on every item, a few at a time.
async function each(items, work, width = 24) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => { while (next < items.length) await work(items[next++]); }));
}

class ProjectFiles {
  // `scratch`: a folder of ours, for the projects that are not a Git repository.
  constructor(root, { scratch }) {
    this.root = fs.realpathSync(root);
    this.scratch = scratch;
    this.cache = new Map();
  }

  // Without a repository, Git still applies the .gitignore of the folder: the
  // repository it needs is made in our data folder, not in the project.
  async gitArgs() {
    try {
      if ((await git(this.root, ['rev-parse', '--is-inside-work-tree'])).trim() === 'true') return [];
    } catch (error) { if (!error.git) throw error; }
    const bare = path.join(this.scratch, 'sans-depot.git');
    if (!fs.existsSync(path.join(bare, 'HEAD'))) await git(this.root, ['init', '-q', '--bare', bare]);
    return [`--git-dir=${bare}`, `--work-tree=${this.root}`];
  }

  // Names and rights only: cheap enough to be asked every few seconds.
  /** @returns {Promise<{ entries: Array<any>, excluded: Array<{ path: string, reason: string }> }>} */
  async list() {
    const base = await this.gitArgs(), entries = new Map(), excluded = [];
    const read = async (cwd, prefix, args) => {
      const staged = base.length ? '' : await git(cwd, ['ls-files', '-z', '-s']);
      const tracked = new Map(staged.split('\0').filter(Boolean).map((line) => { const tab = line.indexOf('\t'); return [line.slice(tab + 1), line.slice(0, 6)]; }));
      const others = (await git(cwd, [...args, 'ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter(Boolean);
      for (const [name, mode] of tracked) {
        // A submodule is a repository of its own.
        if (mode === '160000') { if (fs.existsSync(path.join(cwd, name, '.git'))) await read(path.join(cwd, name), `${prefix}${name}/`, []); }
        else entries.set(prefix + name, { path: prefix + name, mode, tracked: true });
      }
      for (const name of others) if (!name.endsWith('/')) entries.set(prefix + name, { path: prefix + name, mode: '', tracked: false });
    };
    await read(this.root, '', base);
    const kept = [];
    for (const entry of entries.values()) {
      if (OWN.test(entry.path) || (!entry.tracked && CACHES.test(entry.path))) continue;
      const reason = /[\x00-\x1f\x7f\\]/.test(entry.path) || entry.path.split('/').some((part) => part === '..' || part === '' || part.toLowerCase() === '.git') ? 'nom de fichier non pris en charge'
        : secretName(entry.path) || CREDENTIALS.test(entry.path) ? 'fichier de secrets' : '';
      if (reason) excluded.push({ path: entry.path, reason }); else kept.push(entry);
    }
    return { entries: kept.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), excluded };
  }

  // What changes when a file is saved: used to notice that the project moved.
  async signature() {
    const { entries } = await this.list(), marks = new Array(entries.length);
    let latest = 0;
    await each(entries.map((entry, index) => ({ entry, index })), async ({ entry, index }) => {
      try {
        const stat = await fs.promises.lstat(path.join(this.root, entry.path));
        latest = Math.max(latest, stat.mtimeMs);
        marks[index] = `${entry.path}\0${stat.size}\0${stat.mtimeMs}\0${entry.mode}`;
      } catch { marks[index] = ''; }
    });
    return { signature: sha256(marks.join('\n')), latest };
  }

  /**
   * The project as it is now. Every file has the hash of what will be sent.
   * @returns {Promise<{ files: Array<any>, excluded: Array<{ path: string, reason: string }>, fingerprint: string, bytes: number }>}
   */
  async snapshot() {
    const { entries, excluded } = await this.list();
    const stored = await this.lineEndings();
    const directories = new Map(), files = [];
    const real = async (directory) => {
      if (!directories.has(directory)) directories.set(directory, fs.promises.realpath(directory).catch(() => ''));
      return directories.get(directory);
    };
    await each(entries, async (entry) => {
      const absolute = path.join(this.root, entry.path);
      let stat;
      try { stat = await fs.promises.lstat(absolute); } catch { return; } // tracked but deleted here
      const parent = await real(path.dirname(absolute));
      if (!parent || !inside(this.root, parent)) { excluded.push({ path: entry.path, reason: 'lien qui sort du projet' }); return; }
      if (stat.isSymbolicLink() || (entry.mode === '120000' && stat.isFile() && stat.size < 4096)) {
        // Windows writes a link of the repository as a small text file.
        const raw = stat.isSymbolicLink() ? await fs.promises.readlink(absolute) : await fs.promises.readFile(absolute, 'utf8');
        const target = raw.replace(/\\/g, '/');
        const away = path.isAbsolute(raw) || /^[A-Za-z]:|^\//.test(target) || /[\x00-\x1f]/.test(target) || !inside(this.root, path.resolve(parent, raw))
          || (stat.isSymbolicLink() && !inside(this.root, (await fs.promises.realpath(absolute).catch(() => this.root))));
        if (away) excluded.push({ path: entry.path, reason: 'lien qui sort du projet' });
        else files.push({ path: entry.path, link: target, sha: sha256('link ' + target), size: 0, mode: 0o755 });
        return;
      }
      if (!stat.isFile()) return;
      const content = await this.describe(entry, absolute, stat, stored.get(entry.path) || '');
      if (content.secret) { excluded.push({ path: entry.path, reason: `contient : ${content.secret}` }); return; }
      files.push({ path: entry.path, absolute, ...content });
    });
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    excluded.sort((a, b) => (a.path < b.path ? -1 : 1));
    return { files, excluded, fingerprint: sha256(files.map((file) => `${file.mode.toString(8)} ${file.sha} ${file.path}`).join('\n')), bytes: files.reduce((total, file) => total + file.size, 0) };
  }

  // Files Git stores with LF: on the Mac they must not have CRLF.
  async lineEndings() {
    const found = new Map();
    let text = '';
    try { text = await git(this.root, ['ls-files', '-z', '--eol']); } catch (error) { if (!error.git) throw error; }
    for (const line of text.split('\0')) {
      const match = /^i\/(\S*)\s+w\/(\S*)\s+attr\/([^\t]*)\t([\s\S]+)$/.exec(line);
      if (match && match[1] === 'lf' && /crlf|mixed/.test(match[2]) && !/eol=crlf/.test(match[3])) found.set(match[4], 'lf');
    }
    return found;
  }

  async describe(entry, absolute, stat, stored) {
    const key = `${stat.size}:${stat.mtimeMs}:${entry.mode}:${stored}`, known = this.cache.get(entry.path);
    if (known && known.key === key) return known.value;
    let value;
    if (stat.size > IN_MEMORY) {
      const hash = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(absolute)) hash.update(chunk);
      value = { sha: hash.digest('hex'), size: stat.size, mode: this.rights(entry, stat, ''), lf: false, large: true };
    } else {
      const raw = await fs.promises.readFile(absolute);
      const binary = raw.subarray(0, 8000).includes(0), text = binary ? '' : raw.toString('latin1');
      const shebang = text.startsWith('#!');
      const lf = !binary && !WINDOWS_SCRIPT.test(entry.path) && text.includes('\r\n') && (stored === 'lf' || shebang || SCRIPT.test(entry.path));
      const data = lf ? toLf(raw) : raw;
      value = { sha: sha256(data), size: data.length, mode: this.rights(entry, stat, shebang ? '#!' : ''), lf, large: false, secret: binary ? '' : secretContent(text) };
    }
    this.cache.set(entry.path, { key, value });
    return value;
  }
  rights(entry, stat, start) {
    if (entry.mode === '100755' || start === '#!' || SCRIPT.test(entry.path)) return 0o755;
    return process.platform !== 'win32' && !entry.tracked && stat.mode & 0o111 ? 0o755 : 0o644;
  }
}

const toLf = (buffer) => Buffer.from(buffer.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');

// The bytes that `snapshot` described. A file saved since is refused: what
// runs on the Mac must be what the user agreed to.
async function readFile(file) {
  const raw = await fs.promises.readFile(file.absolute).catch(() => null);
  const data = raw && (file.lf ? toLf(raw) : raw);
  if (!data || sha256(data) !== file.sha) throw new MacError('project_moved', { message: 'Le projet a changé pendant l’envoi.' });
  return data;
}

module.exports = { ProjectFiles, readFile, sha256, each, git, inside, toLf };
