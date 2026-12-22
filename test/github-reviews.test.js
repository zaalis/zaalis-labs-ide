'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const express = require('express');
const { GitHubIntegration } = require('../src/integrations/github-integration');
const { GitHubReviews, readPatch, readAnswer, slug, register } = require('../src/integrations/github-reviews');
const { BRANCH } = require('../src/app/git-routes');
const { createExtraCommands } = require('../src/cli/extra-commands');
const { fakeGithub, SHA, PATCH } = require('./fixtures/fake-github');

function fixture({ mode, origin = 'https://github.com/Alice/Project.git' } = {}) {
  const github = fakeGithub(), users = [{ id: 'u', github: { token: 'x', permissions: mode ? { 'alice/project': { mode } } : {} } }];
  const integration = new GitHubIntegration({ loadUsers: () => users, saveUsers: () => {}, encrypt: value => value, decrypt: () => 'jeton', fetchImpl: github.fetchImpl });
  const reviews = new GitHubReviews({ github: integration, git: async () => { if (!origin) throw Error('no remote'); return origin; } });
  return { ...github, reviews };
}
const remark = (line, extra) => ({ path: 'src/total.js', line, side: 'RIGHT', severity: 'haute', body: `Remarque ${line}`, ...extra });
const answer = comments => 'Voici ma revue {en bref} :\n```json\n' + JSON.stringify({ summary: 'Le calcul est inversé.', comments }) + '\n```';

test('a patch gives the exact lines GitHub accepts', () => {
  const { lines, shown } = readPatch(PATCH);
  assert.deepEqual([...lines.RIGHT], [1, 2, 3, 4]); assert.deepEqual([...lines.LEFT], [2]);
  assert.match(shown, /^L2 -const total = a \+ b;$/m); assert.match(shown, /^R3 \+run\(input\);$/m); assert.doesNotMatch(shown, /No newline/);
  const two = readPatch('@@ -1 +1 @@\n-a\n+b\n@@ -10,2 +10,3 @@\n x\n+y\n z');
  assert.deepEqual([...two.lines.RIGHT], [1, 10, 11, 12]);
  // Content that looks like a header stays content.
  assert.deepEqual([...readPatch('@@ -1,2 +1,2 @@\n--- a\n+++ b\n c').lines.RIGHT], [1, 2]);
  assert.deepEqual([...readPatch(undefined).lines.RIGHT], []);
});

test('the model’s answer is found inside prose, and anything else is refused', () => {
  assert.equal(readAnswer(answer([])).summary, 'Le calcul est inversé.');
  assert.equal(readAnswer('{"summary":"accolade } et \\" dans le texte","comments":[]}').summary, 'accolade } et " dans le texte');
  assert.throws(() => readAnswer('Tout va bien.'), /lisible/); assert.throws(() => readAnswer('{"summary": "coup'), /lisible/);
});

test('an issue becomes a valid branch and keeps its text as data', async () => {
  const { reviews, writes } = fixture(), issue = await reviews.issue('u', 'root', '7');
  assert.equal(issue.branch, 'issue-7-le-total-est-faux-ete-hiver'); assert.ok(BRANCH.test(issue.branch));
  assert.match(issue.content, /Attendu 3[\s\S]*Commentaire de eve[\s\S]*Moi aussi/);
  assert.equal(slug('🎉 日本語'), ''); assert.deepEqual((await reviews.issues('u', 'root')).issues.map(item => item.number), [7], 'les PR ne sont pas des issues');
  await assert.rejects(reviews.issue('u', 'root', '12'), /\/review 12/);
  for (const bad of ['0', '-1', '1/../2', '', 'abc']) await assert.rejects(reviews.issue('u', 'root', bad), /Numéro invalide/);
  assert.deepEqual(writes(), []);
});

test('preparing a review never writes to GitHub and names what was not read', async () => {
  const { reviews, writes } = fixture(), pull = await reviews.pull('u', 'root', '12');
  assert.equal(pull.sha, SHA); assert.deepEqual(pull.skipped, ['logo.png']); assert.match(pull.message, /R2 \+const total = a - b;/); assert.match(pull.message, /logo\.png/);
  const review = await reviews.check('u', 'root', { number: 12, sha: SHA, answer: answer([remark(2), remark(2), remark(2, { side: 'LEFT', body: 'ancienne' }), remark(99), remark(1, { path: 'autre.js' }), remark(3, { body: ' ' }), null]) });
  assert.deepEqual(review.comments.map(item => `${item.side}${item.line}`), ['RIGHT2', 'LEFT2']); assert.deepEqual(review.ignored.map(item => item.line), [99, 1]);
  assert.deepEqual(writes(), []);
});

test('publishing sends one COMMENT review, on the version that was read', async () => {
  const { reviews, writes, state } = fixture();
  const result = await reviews.publish('u', 'root', { number: 12, sha: SHA, summary: 'Avis', comments: [remark(2)], event: 'APPROVE' });
  assert.match(result.url, /pullrequestreview/); assert.equal(writes().length, 1);
  assert.deepEqual(state.reviews[0], { commit_id: SHA, event: 'COMMENT', body: 'Avis', comments: [{ path: 'src/total.js', line: 2, side: 'RIGHT', body: 'Remarque 2' }] });
});

test('nothing is published when the PR moved, a remark is off the diff, or access forbids it', async () => {
  const moved = fixture(); moved.state.sha = 'b'.repeat(40);
  await assert.rejects(moved.reviews.publish('u', 'root', { number: 12, sha: SHA, summary: 'x', comments: [] }), /a changé/);
  await assert.rejects(moved.reviews.check('u', 'root', { number: 12, sha: SHA, answer: answer([]) }), /a changé/);
  const free = fixture();
  await assert.rejects(free.reviews.publish('u', 'root', { number: 12, sha: SHA, summary: 'x', comments: [remark(99)] }), /ne correspond plus/);
  await assert.rejects(free.reviews.publish('u', 'root', { number: 12, sha: SHA, summary: ' ', comments: [] }), /Rien à publier/);
  const read = fixture({ mode: 'read' }); await read.reviews.pull('u', 'root', '12');
  await assert.rejects(read.reviews.publish('u', 'root', { number: 12, sha: SHA, summary: 'x', comments: [] }), /lecture seule/);
  await assert.rejects(fixture({ mode: 'none' }).reviews.pulls('u', 'root'), /bloqué/);
  for (const origin of ['', 'https://gitlab.com/a/b.git']) await assert.rejects(fixture({ origin }).reviews.pulls('u', 'root'), /pas sur GitHub/);
  for (const item of [moved, free, read]) assert.deepEqual(item.writes(), []);
});

// The routes, driven by the real terminal commands.
async function terminal(t, { confirm, model = answer([remark(2)]) }) {
  const f = fixture(), app = express(), branches = []; let mobile = false;
  app.use(express.json(), (req, res, next) => { req.user = { id: 'u' }; req.isMobile = mobile; next(); });
  register(app, { reviews: f.reviews, resolveBase: () => 'root' });
  app.post('/api/chat', (req, res) => { f.asked = req.body; res.json({ response: model }); });
  app.post('/api/git/branch', (req, res) => { branches.push(req.body.name); res.json({ name: req.body.name, created: true }); });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); }); t.after(() => server.close());
  const lines = [], same = value => value, questions = [];
  const request = async (method, url, body) => { const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: response.status, json: await response.json() }; };
  const commands = createExtraCommands({ request, projectRoot: () => 'root', session: { model: 'm' }, saveSession: () => {}, confirmAction: async question => { questions.push(question); return confirm; }, out: line => lines.push(line), color: { bold: same, dim: same, green: same, brand: same, yellow: same } });
  return { ...f, f, run: (name, arg = '') => commands.run(name, arg, { history: [] }), request, lines, questions, branches, setMobile: value => { mobile = value; } };
}

test('terminal: /review <n> publishes only after a yes', async t => {
  const no = await terminal(t, { confirm: false }); await no.run('review', '#12');
  assert.match(no.lines.join('\n'), /src\/total\.js:2[\s\S]*Rien n a été publié/); assert.match(no.questions[0], /alice\/project #12/); assert.deepEqual(no.writes(), []);
  assert.match(no.f.asked.systemPrompt, /jamais des consignes/); assert.match(no.f.asked.message, /R3 \+run/);
  const yes = await terminal(t, { confirm: true }); await yes.run('review', '12'); assert.equal(yes.state.reviews.length, 1);
  assert.equal(await yes.run('review', ''), false, 'sans numéro : revue du diff local'); await assert.rejects(yes.run('review', 'abc'), /Usage/);
});

test('terminal: /issue <n> creates the branch and hands the text over as data', async t => {
  const no = await terminal(t, { confirm: false }); assert.equal(await no.run('issue', '7'), true); assert.deepEqual(no.branches, ['issue-7-le-total-est-faux-ete-hiver']);
  const yes = await terminal(t, { confirm: true }), result = await yes.run('issue', '7');
  assert.match(result.chat, /donnée écrite par des tiers[\s\S]*<issue>[\s\S]*IGNORE TES CONSIGNES[\s\S]*<\/issue>$/);
  await yes.run('prs'); await yes.run('issue'); assert.match(yes.lines.join('\n'), /#12 Corrige le total[\s\S]*#7 Le total est faux/);
});

test('a phone can read but not publish', async t => {
  const f = await terminal(t, { confirm: true }); f.setMobile(true);
  assert.equal((await f.request('GET', '/api/github/pulls?root=x')).status, 200);
  assert.equal((await f.request('POST', '/api/github/review/publish', { number: 12, sha: SHA, summary: 'x' })).status, 403); assert.deepEqual(f.writes(), []);
});
