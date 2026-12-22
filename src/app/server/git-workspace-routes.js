// @ts-check
'use strict';

// Branches and diff of the open project.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const platformRuntime = require('../../runtime/platform-runtime');

const { APP_DIR, DATA_DIR, app } = require('./environment');
const { githubIntegration } = require('./services');
const { detectCli, resolveBase } = require('./file-routes');

function workspaceGit(root, args) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', root, ...args], { timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || 'Git est indisponible.').trim()));
      else resolve(stdout.trim());
    });
  });
}

async function workspaceBranches(root) {
  const inside = await workspaceGit(root, ['rev-parse', '--is-inside-work-tree']).catch(() => '');
  if (inside !== 'true') return { repo: false, branch: '', branches: [] };
  const [branch, listing, commit] = await Promise.all([
    workspaceGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => ''),
    workspaceGit(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/']),
    workspaceGit(root, ['rev-parse', '--short', 'HEAD']).catch(() => '')
  ]);
  return { repo: true, branch, commit, branches: listing ? listing.split(/\r?\n/) : [] };
}

app.get('/api/workspace-branches', async (req, res) => {
  if (req.isMobile || req.isTunnel || req.isBrowser) return res.sendStatus(403);
  if (typeof req.query.root !== 'string' || !path.isAbsolute(req.query.root)) return res.sendStatus(400);
  try { res.json(await workspaceBranches(req.query.root)); }
  catch (error) { res.status(409).json({ error: error.message }); }
});

const workspaceGitWrites = new Set();
app.post('/api/workspace-branches', async (req, res) => {
  if (req.isMobile || req.isTunnel || req.isBrowser) return res.sendStatus(403);
  const { root, branch, action } = req.body || {};
  if (typeof root !== 'string' || !path.isAbsolute(root) || !['switch', 'worktree'].includes(action)) return res.sendStatus(400);
  let lock;
  try {
    const base = fs.realpathSync(root);
    const project = (req.user.recentProjects || []).some(candidate => {
      try { return fs.realpathSync(candidate) === base; } catch { return false; }
    });
    if (!project) return res.status(403).json({ error: 'Ouvrez le dossier dans les projets Zaalis avant de modifier Git.' });
    const common = await workspaceGit(base, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (workspaceGitWrites.has(common)) return res.status(409).json({ error: 'Une opération Git est déjà en cours.' });
    lock = common;
    workspaceGitWrites.add(lock);
    if (action === 'worktree') {
      const name = 'zaalis/' + crypto.randomUUID().slice(0, 8);
      const parent = path.join(DATA_DIR, 'worktrees', req.user.id);
      fs.mkdirSync(parent, { recursive: true });
      const target = path.join(parent, path.basename(base) + '-' + name.split('/')[1]);
      await workspaceGit(base, ['worktree', 'add', '-b', name, '--', target, 'HEAD']);
      return res.json({ root: target, branch: name });
    }
    const info = await workspaceBranches(base);
    if (!info.branches.includes(branch) || branch.startsWith('-')) return res.status(400).json({ error: 'Branche locale inconnue.' });
    if (info.branch !== branch) {
      const changes = await workspaceGit(base, ['status', '--porcelain']);
      if (changes) return res.status(409).json({ error: 'Le dossier contient des modifications. Validez-les avant de changer de branche, ou ouvrez un worktree.' });
      await workspaceGit(base, ['switch', '--no-guess', '--', branch]);
    }
    res.json(await workspaceBranches(base));
  } catch (error) {
    res.status(409).json({ error: error.message });
  } finally {
    if (lock) workspaceGitWrites.delete(lock);
  }
});

// GET /api/gitdiff?root=...  -> { available, repo, branch, status, unstaged, staged }
app.get('/api/gitdiff', async (req, res) => {
  try {
    const base = resolveBase(req.query.root);
    if (!req.query.root && !base.startsWith(APP_DIR)) return res.status(403).json({ error: 'Access denied' });
    const git = await detectCli('git');
    if (!git.available) return res.json({ available: false, error: 'git introuvable' });
    const run = (args) => new Promise((resolve) => {
      execFile('git', ['-C', base, ...args], { timeout: 15000, maxBuffer: 1024 * 1024 * 16, windowsHide: true },
        (e, so) => resolve(e && !so ? '' : String(so || '')));
    });
    const inside = (await run(['rev-parse', '--is-inside-work-tree'])).trim();
    if (inside !== 'true') return res.json({ available: true, repo: false });
    const branch = (await run(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    const status = await run(['status', '--porcelain=v1']);
    const unstaged = await run(['diff']);
    const staged = await run(['diff', '--staged']);
    const cap = (s) => (s.length > 60000 ? s.slice(0, 60000) + '\n... (tronqué)' : s);
    res.json({ available: true, repo: true, branch, status: cap(status), unstaged: cap(unstaged), staged: cap(staged) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

require('../git-routes').register(app, { resolveBase, environment: () => platformRuntime.environment(), githubToken: (id) => githubIntegration.token(id) || '' });
const githubReviews = require('../../integrations/github-reviews');
githubReviews.register(app, { resolveBase, reviews: new githubReviews.GitHubReviews({ github: githubIntegration, git: (root, args) => githubIntegration.git(root, args) }) });
