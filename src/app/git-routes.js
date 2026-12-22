// @ts-check
'use strict';

// Git actions behind /commit, /pr, /branch and /pr-comments (IDE, editor and
// terminal). Each one runs git or gh directly, without a shell, so a commit
// message or a branch name is never interpreted as a command.

const { execFile } = require('node:child_process');
const { scanStaged } = require('./secret-scan');

const BRANCH = /^(?!-)(?!.*\.\.)(?!.*[\x00-\x20~^:?*[\\])(?!.*@\{)[^/][\x21-\x7e]{0,199}(?<![./])$/;

function register(app, { resolveBase, environment, githubToken }) {
  const run = (cmd, args, cwd, { timeout = 60000, token = '' } = {}) => new Promise((resolve) => {
    const env = { ...environment(), GIT_TERMINAL_PROMPT: '0', ...(token ? { GH_TOKEN: token, GITHUB_TOKEN: token } : {}) };
    execFile(cmd, args, { cwd, timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env }, (error, stdout, stderr) => {
      resolve({ ok: !error, code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), missing: error && error.code === 'ENOENT' });
    });
  });
  const fail = (res, error, status = 400) => res.status(status).json({ error: String(error).trim().slice(0, 2000) || 'Erreur Git.' });
  async function repo(req) {
    const root = resolveBase(req.query.root || req.body?.root);
    const inside = await run('git', ['rev-parse', '--is-inside-work-tree'], root, { timeout: 15000 });
    if (inside.missing) throw Object.assign(new Error('git est introuvable sur ce PC.'), { status: 400 });
    if (inside.stdout.trim() !== 'true') throw Object.assign(new Error('Ce dossier n’est pas un dépôt Git.'), { status: 400 });
    return root;
  }
  const desktop = (req, res) => {
    if (req.isMobile || req.isBrowser || req.isTunnel) { res.status(403).json({ error: 'Action réservée au desktop.' }); return false; }
    return true;
  };

  app.get('/api/git/branches', async (req, res) => {
    try {
      const root = await repo(req);
      const out = await run('git', ['branch', '--format=%(HEAD)%09%(refname:short)%09%(upstream:short)%09%(committerdate:relative)'], root);
      if (!out.ok) return fail(res, out.stderr);
      const branches = out.stdout.split('\n').filter(Boolean).map((line) => {
        const [head, name, upstream, date] = line.split('\t');
        return { name, current: head === '*', upstream: upstream || '', date: date || '' };
      });
      res.json({ branches, current: branches.find((b) => b.current)?.name || '' });
    } catch (error) { fail(res, error.message, error.status); }
  });

  app.post('/api/git/branch', async (req, res) => {
    if (!desktop(req, res)) return;
    try {
      const root = await repo(req);
      const name = String(req.body?.name || '').trim();
      if (!BRANCH.test(name)) return fail(res, 'Nom de branche invalide.');
      const exists = (await run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], root)).ok;
      const out = await run('git', exists ? ['switch', name] : ['switch', '-c', name], root);
      if (!out.ok) return fail(res, out.stderr || out.stdout);
      res.json({ name, created: !exists, output: (out.stderr + out.stdout).trim() });
    } catch (error) { fail(res, error.message, error.status); }
  });

  // Stages everything (like `git add -A`) unless `staged` asks for the index
  // as it is, then commits with the given message.
  app.post('/api/git/commit', async (req, res) => {
    if (!desktop(req, res)) return;
    try {
      const root = await repo(req);
      const message = String(req.body?.message || '').replace(/\r\n?/g, '\n').trim();
      if (!message || message.length > 20000) return fail(res, 'Message de commit vide ou trop long.');
      // The index as it was, to put it back if the commit is refused.
      const before = (await run('git', ['write-tree'], root)).stdout.trim();
      if (req.body?.staged !== true) {
        const add = await run('git', ['add', '-A'], root);
        if (!add.ok) return fail(res, add.stderr);
      }
      if (req.body?.allowSecrets !== true) {
        const names = await run('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], root);
        const patch = await run('git', ['diff', '--cached', '--no-ext-diff', '--no-color', '--unified=0'], root);
        // A diff too large to read is refused rather than passed unchecked.
        if (!names.ok || !patch.ok) return fail(res, 'Contrôle des secrets impossible (diff trop volumineux) : committez en plusieurs fois.');
        const found = scanStaged(names.stdout.split('\0').filter(Boolean), patch.stdout);
        if (found.length) {
          if (before) await run('git', ['read-tree', before], root);
          return fail(res, `Commit bloqué, secret probable : ${found.slice(0, 8).map((item) => `${item.file} (${item.reason})`).join(', ')}. Ajoutez ces fichiers à .gitignore ou retirez la clé. Si c’est voulu : /commit --force <message>.`, 409);
        }
      }
      const out = await run('git', ['commit', '-m', message], root);
      if (!out.ok) return fail(res, (out.stdout + '\n' + out.stderr).trim());
      const sha = (await run('git', ['rev-parse', '--short', 'HEAD'], root)).stdout.trim();
      res.json({ sha, output: out.stdout.trim() });
    } catch (error) { fail(res, error.message, error.status); }
  });

  app.post('/api/git/fetch', async (req, res) => {
    if (!desktop(req, res)) return;
    try {
      const root = await repo(req);
      const out = await run('git', ['fetch', '--prune'], root, { timeout: 180000 });
      if (!out.ok) return fail(res, out.stderr || out.stdout);
      const status = await run('git', ['status', '--short', '--branch'], root);
      res.json({ output: (out.stderr + out.stdout).trim(), tracking: status.stdout.split('\n')[0] || '' });
    } catch (error) { fail(res, error.message, error.status); }
  });

  // Fast-forward only: a pull never creates a merge or rewrites local commits.
  app.post('/api/git/pull', async (req, res) => {
    if (!desktop(req, res)) return;
    try {
      const root = await repo(req);
      const out = await run('git', ['pull', '--ff-only'], root, { timeout: 180000 });
      if (!out.ok) return fail(res, `git pull impossible sans fusion : ${(out.stderr || out.stdout).trim()}`);
      res.json({ output: (out.stdout + out.stderr).trim() });
    } catch (error) { fail(res, error.message, error.status); }
  });

  // Latest workflow runs of the current branch, with the log of the last failure.
  app.get('/api/git/ci', async (req, res) => {
    try {
      const root = await repo(req);
      const token = githubToken(req.user.id);
      const branch = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], root)).stdout.trim();
      const out = await run('gh', ['run', 'list', ...(branch && branch !== 'HEAD' ? ['--branch', branch] : []), '--limit', '10', '--json', 'databaseId,name,displayTitle,status,conclusion,url,createdAt'], root, { token });
      if (out.missing) return fail(res, 'gh (GitHub CLI) n’est pas installé : https://cli.github.com');
      if (!out.ok) return fail(res, out.stderr || 'Lecture de la CI impossible.');
      const runs = JSON.parse(out.stdout || '[]');
      const failed = runs.find((item) => item.conclusion === 'failure');
      let log = '';
      if (failed) {
        const view = await run('gh', ['run', 'view', String(failed.databaseId), '--log-failed'], root, { token, timeout: 120000 });
        if (view.ok) log = view.stdout.slice(-12000);
      }
      res.json({ branch, runs, failed: failed ? failed.databaseId : null, log });
    } catch (error) { fail(res, error.message, error.status); }
  });

  // Push the current branch, then open the pull request with gh when it is
  // installed; otherwise hand back GitHub's "compare" page.
  app.post('/api/git/pr', async (req, res) => {
    if (!desktop(req, res)) return;
    try {
      const root = await repo(req);
      const token = githubToken(req.user.id);
      const branch = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], root)).stdout.trim();
      if (!branch || branch === 'HEAD') return fail(res, 'Aucune branche active (HEAD détaché).');
      const base = String(req.body?.base || '').trim();
      if (base && !BRANCH.test(base)) return fail(res, 'Branche de base invalide.');
      if (base && base === branch) return fail(res, 'La branche actuelle est la branche de base : créez d’abord une branche (/branch nom).');
      const push = await run('git', ['push', '-u', 'origin', 'HEAD'], root, { timeout: 120000 });
      if (!push.ok) return fail(res, `git push a échoué : ${(push.stderr || push.stdout).trim()}`);
      const title = String(req.body?.title || '').trim().slice(0, 250);
      const body = String(req.body?.body || '').slice(0, 60000);
      const gh = await run('gh', ['pr', 'create', ...(title ? ['--title', title, '--body', body || title] : ['--fill']), ...(base ? ['--base', base] : [])], root, { timeout: 120000, token });
      if (gh.ok) return res.json({ url: (gh.stdout.match(/https:\/\/\S+/) || [''])[0], branch, created: true });
      const existing = /already exists/i.test(gh.stderr) ? (gh.stderr.match(/https:\/\/\S+/) || [''])[0] : '';
      if (existing) return res.json({ url: existing, branch, created: false, existing: true });
      const remote = (await run('git', ['remote', 'get-url', 'origin'], root)).stdout.trim();
      const match = /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/.exec(remote);
      if (!match) return fail(res, gh.missing ? 'gh (GitHub CLI) n’est pas installé et le dépôt distant n’est pas sur GitHub.' : (gh.stderr || 'Création de la PR impossible.'));
      res.json({ branch, created: false, pushed: true, compareUrl: `https://github.com/${match[1]}/${match[2]}/compare/${base ? encodeURIComponent(base) + '...' : ''}${encodeURIComponent(branch)}?expand=1`, note: gh.missing ? 'gh n’est pas installé' : (gh.stderr || '').trim().slice(0, 400) });
    } catch (error) { fail(res, error.message, error.status); }
  });

  app.get('/api/git/pr-comments', async (req, res) => {
    try {
      const root = await repo(req);
      const number = req.query.number ? String(req.query.number) : '';
      if (number && !/^\d{1,7}$/.test(number)) return fail(res, 'Numéro de PR invalide.');
      const out = await run('gh', ['pr', 'view', ...(number ? [number] : []), '--json', 'number,title,url,state,comments,reviews'], root, { token: githubToken(req.user.id) });
      if (out.missing) return fail(res, 'gh (GitHub CLI) n’est pas installé : https://cli.github.com');
      if (!out.ok) return fail(res, out.stderr || 'Aucune pull request pour cette branche.');
      const pr = JSON.parse(out.stdout);
      const items = [
        ...(pr.comments || []).map((c) => ({ kind: 'comment', author: c.author?.login || '', body: c.body || '', at: c.createdAt })),
        ...(pr.reviews || []).filter((r) => r.body || r.state !== 'COMMENTED').map((r) => ({ kind: 'review', state: r.state, author: r.author?.login || '', body: r.body || '', at: r.submittedAt })),
      ].sort((a, b) => String(a.at).localeCompare(String(b.at)));
      // Inline review comments (on a line of code) come from the REST API.
      const repoInfo = await run('gh', ['repo', 'view', '--json', 'nameWithOwner'], root, { token: githubToken(req.user.id) });
      let inline = [];
      if (repoInfo.ok) {
        const name = JSON.parse(repoInfo.stdout).nameWithOwner;
        const api = await run('gh', ['api', `repos/${name}/pulls/${pr.number}/comments`, '--paginate'], root, { token: githubToken(req.user.id) });
        if (api.ok) { try { inline = JSON.parse(api.stdout).map((c) => ({ kind: 'inline', author: c.user?.login || '', body: c.body || '', path: c.path, line: c.line || c.original_line, at: c.created_at })); } catch { /* not valid JSON: the fallback applies */ } }
      }
      res.json({ number: pr.number, title: pr.title, url: pr.url, state: pr.state, items: [...items, ...inline] });
    } catch (error) { fail(res, error.message, error.status); }
  });

  app.get('/api/dir-exists', (req, res) => {
    const fs = require('node:fs');
    const target = String(req.query.path || '');
    let directory = false;
    try { directory = require('node:path').isAbsolute(target) && fs.statSync(target).isDirectory(); } catch { /* missing or unreadable: skipped */ }
    res.json({ path: target, directory });
  });
}

module.exports = { register, BRANCH };
