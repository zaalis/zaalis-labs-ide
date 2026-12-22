'use strict';

// File checkpoints for /rewind: before each agent turn the project folder is
// snapshotted into a private Git repository kept in the data directory. The
// user's own repository (if any) is never touched: the shadow repository has
// its own GIT_DIR and only reads the working tree.
//
// Restoring a checkpoint puts every tracked file back as it was and removes
// the files created afterwards. Ignored files (.gitignore, node_modules…) are
// neither saved nor removed.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const EXCLUDES = ['node_modules/', '.git/', '.zaalis/checkpoints/', 'target/', 'dist/', 'build/', '.next/', '.venv/', 'venv/', '__pycache__/', '*.pyc', '.DS_Store', 'Thumbs.db'];
const MAX_FILES = 20000;

function git(args, { gitDir, workTree, timeout = 30000, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['--git-dir', gitDir, '--work-tree', workTree, '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.longpaths=true', ...args], {
      cwd: workTree, timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'zaalis', GIT_AUTHOR_EMAIL: 'checkpoints@zaalis.local', GIT_COMMITTER_NAME: 'zaalis', GIT_COMMITTER_EMAIL: 'checkpoints@zaalis.local' },
    }, (error, stdout, stderr) => {
      if (error) return reject(Object.assign(new Error(String(stderr || error.message).trim().slice(0, 400)), { code: error.code }));
      resolve(String(stdout));
    });
    if (input !== undefined) { child.stdin.end(input); }
  });
}

class FileCheckpoints {
  constructor(dataDir) { this.base = path.join(dataDir, 'checkpoints'); this.queue = new Map(); }
  gitDir(userId, root) {
    const key = crypto.createHash('sha256').update(`${userId}\n${path.resolve(root).toLowerCase()}`).digest('hex').slice(0, 32);
    return path.join(this.base, key);
  }
  // One operation at a time per project: two turns must not share an index.
  serial(gitDir, work) {
    const previous = this.queue.get(gitDir) || Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    this.queue.set(gitDir, next);
    return next;
  }
  async ensure(gitDir, root) {
    if (!fs.existsSync(path.join(gitDir, 'HEAD'))) {
      fs.mkdirSync(gitDir, { recursive: true });
      await git(['init', '-q'], { gitDir, workTree: root });
    }
    fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'info', 'exclude'), EXCLUDES.join('\n') + '\n');
  }
  // Returns { id, files } or null when the folder cannot be snapshotted.
  create(userId, root, label = '') {
    if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) return Promise.resolve(null);
    // A whole drive or the whole profile is not a project: never snapshot it.
    const resolved = path.resolve(root);
    if (path.parse(resolved).root === resolved || resolved.toLowerCase() === path.resolve(require('node:os').homedir()).toLowerCase()) return Promise.resolve(null);
    const gitDir = this.gitDir(userId, root);
    return this.serial(gitDir, async () => {
      await this.ensure(gitDir, root);
      const listed = await git(['ls-files', '--others', '--cached', '--exclude-standard', '-z'], { gitDir, workTree: root });
      const count = listed.split('\0').filter(Boolean).length;
      if (count > MAX_FILES) return null;
      await git(['add', '-A', '--ignore-errors', '.'], { gitDir, workTree: root, timeout: 60000 }).catch(() => {});
      const tree = (await git(['write-tree'], { gitDir, workTree: root })).trim();
      let parent = '';
      try { parent = (await git(['rev-parse', '-q', '--verify', 'HEAD'], { gitDir, workTree: root })).trim(); } catch { /* unavailable: the previous state is kept */ }
      // The same request again on unchanged files (a retry): reuse that point.
      // A new request gets its own entry, so /rewind lists one per turn.
      if (parent && label !== 'avant restauration') {
        const [parentTree, parentSubject] = (await git(['log', '-1', '--format=%T%x09%s', parent], { gitDir, workTree: root }).catch(() => '')).trim().split('\t');
        if (parentTree === tree && String(parentSubject || '').replace(/^checkpoint \S+ ?/, '').trim() === String(label).replace(/\s+/g, ' ').slice(0, 120).trim()) return { id: parent, files: count, at: Date.now(), reused: true };
      }
      const message = `checkpoint ${new Date().toISOString()} ${String(label).replace(/\s+/g, ' ').slice(0, 120)}`;
      const commit = (await git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message], { gitDir, workTree: root })).trim();
      await git(['update-ref', 'HEAD', commit], { gitDir, workTree: root });
      return { id: commit, files: count, at: Date.now() };
    }).catch(() => null);
  }
  list(userId, root, limit = 30) {
    const gitDir = this.gitDir(userId, root);
    if (!fs.existsSync(path.join(gitDir, 'HEAD'))) return Promise.resolve([]);
    return git(['log', `-${limit}`, '--format=%H%x09%ct%x09%s'], { gitDir, workTree: root })
      .then((out) => out.split('\n').filter(Boolean).map((line) => {
        const [id, ct, subject] = line.split('\t');
        return { id, at: Number(ct) * 1000, label: String(subject || '').replace(/^checkpoint \S+ ?/, '') };
      })).catch(() => []);
  }
  // What restoring would change, without changing anything.
  async preview(userId, root, id) {
    const gitDir = this.gitDir(userId, root);
    if (!/^[0-9a-f]{40}$/.test(String(id))) throw Object.assign(new Error('Point de restauration invalide.'), { status: 400 });
    return this.serial(gitDir, async () => {
      await git(['add', '-A', '--ignore-errors', '.'], { gitDir, workTree: root, timeout: 60000 }).catch(() => {});
      const out = await git(['diff', '--cached', '--name-status', '--no-renames', id], { gitDir, workTree: root });
      return out.split('\n').filter(Boolean).map((line) => { const [status, ...rest] = line.split('\t'); return { status, path: rest.join('\t') }; });
    });
  }
  // Put the folder back as it was at checkpoint `id`.
  async restore(userId, root, id) {
    const gitDir = this.gitDir(userId, root);
    if (!/^[0-9a-f]{40}$/.test(String(id))) throw Object.assign(new Error('Point de restauration invalide.'), { status: 400 });
    // Keep what is there now, so a restore can itself be undone.
    const safety = await this.create(userId, root, 'avant restauration');
    return this.serial(gitDir, async () => {
      await git(['cat-file', '-e', `${id}^{commit}`], { gitDir, workTree: root });
      await git(['add', '-A', '--ignore-errors', '.'], { gitDir, workTree: root, timeout: 60000 }).catch(() => {});
      const added = (await git(['diff', '--cached', '--name-only', '--diff-filter=A', '--no-renames', '-z', id], { gitDir, workTree: root })).split('\0').filter(Boolean);
      const resolvedRoot = path.resolve(root);
      for (const rel of added) {
        const full = path.resolve(root, rel);
        if (!full.startsWith(resolvedRoot + path.sep)) continue;
        try { fs.rmSync(full, { force: true }); } catch { /* already gone: nothing left to undo */ }
        // Folders the turn created and that are now empty go too.
        for (let dir = path.dirname(full); dir.startsWith(resolvedRoot + path.sep); dir = path.dirname(dir)) {
          try { fs.rmdirSync(dir); } catch { break; }
        }
      }
      await git(['read-tree', id], { gitDir, workTree: root });
      await git(['checkout-index', '-a', '-f'], { gitDir, workTree: root, timeout: 60000 });
      return { restored: id, removed: added.length, safety: safety && safety.id };
    });
  }
}

module.exports = { FileCheckpoints };
