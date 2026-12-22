'use strict';
// End-to-end check of the Glyphes server with a fake OpenAI-compatible model:
// accounts stay separate, supervised actions wait for a click, autonomous
// actions run, permanent deletions always wait, decisions resume the Glyph.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glyphes-test-'));
process.env.GLYPHES_DATA = dir;
process.env.PUBLIC_URL = 'http://localhost:0';

// Fake model: scripted replies keyed by the last user text.
let script = [];
const calls = [];
const model = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    const request = JSON.parse(body);
    calls.push(request);
    const step = script.shift();
    const next = (typeof step === 'function' ? step(request) : step) || { content: 'ok' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: next.content || '', tool_calls: next.tool_calls } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
});

const { server, createSession, upsertUser } = require('../index.js');
const db = require('../db');
const models = require('../models');
const google = require('../google');
const web = require('../web');
let base, alice, bob, aliceToken, bobToken;

function call(token, method, url, body) {
  return fetch(base + url, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
}
const settle = async (glyphId) => {
  for (let i = 0; i < 100; i++) {
    await new Promise(r => setTimeout(r, 20));
    if (!require('../agent').busy(glyphId)) return;
  }
};
const toolCall = (name, args) => ({ tool_calls: [{ id: 'c' + Math.random().toString(36).slice(2), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

test.before(async () => {
  await new Promise(r => model.listen(0, '127.0.0.1', r));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  alice = upsertUser({ id: 'galice', email: 'alice@example.com', name: 'Alice', picture: '' }).user;
  bob = upsertUser({ id: 'gbob', email: 'bob@example.com', name: 'Bob', picture: '' }).user;
  aliceToken = createSession(alice.id, 'device', 'test');
  bobToken = createSession(bob.id, 'device', 'test');
  // The fake model is on loopback; bypass the https/public checks used for real providers.
  for (const u of [alice, bob]) db.run(`INSERT INTO model_creds (user_id, provider, label, data_enc, models, updated_at) VALUES (?, 'fake', 'Fake', ?, '["m1"]', 0)`,
    u.id, require('../secrets').seal(JSON.stringify({ baseUrl: 'https://placeholder', key: 'k' }), `model:${u.id}:fake`));
  // Route the placeholder to the fake model.
  const realFetch = global.fetch;
  global.fetch = (url, opts) => realFetch(String(url).replace('https://placeholder', `http://127.0.0.1:${model.address().port}`), opts);
  // Pretend Google Tasks + Calendar are connected for Alice, with fake API calls.
  db.run("INSERT INTO google_tokens (user_id, refresh_enc, access_enc, expires_at, scopes) VALUES (?, NULL, NULL, 0, ?)", alice.id,
    'https://www.googleapis.com/auth/tasks https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.readonly');
  google.tasksCreate = async (u, a) => ({ id: 't1', title: a.title });
  google.calendarDelete = async () => ({ deleted: true });
});
test.after(() => { server.close(); model.close(); });

test('a new account gets its first Glyph, and accounts are isolated', async () => {
  const a = await call(aliceToken, 'GET', '/api/glyphs');
  assert.equal(a.status, 200);
  assert.equal(a.body.glyphs.length, 1);
  assert.equal(a.body.glyphs[0].name, 'Nova');
  const b = await call(bobToken, 'GET', `/api/glyphs/${a.body.glyphs[0].id}/messages`);
  assert.equal(b.status, 404, 'Bob cannot read Alice’s Glyph');
  const anon = await fetch(base + '/api/glyphs').then(r => r.status);
  assert.equal(anon, 401);
});

test('cookie sessions need the app header for writes (CSRF)', async () => {
  const token = createSession(alice.id, 'web');
  const r = await fetch(base + '/api/glyphs', { method: 'POST', headers: { Cookie: `glyphes=${token}`, 'Content-Type': 'application/json' }, body: '{"name":"X"}' });
  assert.equal(r.status, 403);
});

test('supervised: a write waits for Confirmer, then runs and the Glyph resumes', async () => {
  const g = (await call(aliceToken, 'POST', '/api/glyphs', { name: 'Coach', variant: 'jade', mode: 'supervised', model: 'fake::m1' })).body.glyph;
  await settle(g.id);
  script = [toolCall('tasks_create', { title: 'Séance de sport' }), { content: 'Je te prépare la tâche, confirme-la.' }];
  await call(aliceToken, 'POST', `/api/glyphs/${g.id}/messages`, { text: 'Ajoute une tâche séance de sport' });
  await settle(g.id);
  let state = (await call(aliceToken, 'GET', `/api/glyphs/${g.id}/messages`)).body;
  assert.equal(state.actions.length, 1, 'one pending action');
  assert.equal(state.actions[0].card.title, 'Créer cette tâche ?');
  const glyph = (await call(aliceToken, 'GET', '/api/glyphs')).body.glyphs.find(x => x.id === g.id);
  assert.equal(glyph.status, 'waiting');
  assert.equal(glyph.taskLabel, 'Création tâche');

  // Bob cannot decide Alice's action.
  assert.equal((await call(bobToken, 'POST', `/api/actions/${state.actions[0].id}`, { approve: true })).status, 404);

  script = [{ content: 'C’est fait ✅' }];
  const decided = await call(aliceToken, 'POST', `/api/actions/${state.actions[0].id}`, { approve: true });
  assert.equal(decided.body.action.status, 'done');
  assert.equal((await call(aliceToken, 'POST', `/api/actions/${state.actions[0].id}`, { approve: true })).status, 409, 'no double run');
  await settle(g.id);
  state = (await call(aliceToken, 'GET', `/api/glyphs/${g.id}/messages`)).body;
  assert.equal(state.actions.length, 0);
  assert.equal(state.messages.at(-1).content, 'C’est fait ✅');
  assert.ok(state.messages.some(m => m.data.event && m.data.label.startsWith('Confirmé')));
});

test('autonomous: a write runs at once, a permanent deletion still waits', async () => {
  const g = (await call(aliceToken, 'POST', '/api/glyphs', { name: 'Auto', mode: 'autonomous', model: 'fake::m1' })).body.glyph;
  await settle(g.id);
  script = [toolCall('tasks_create', { title: 'Courses' }), { content: 'Ajouté.' }];
  await call(aliceToken, 'POST', `/api/glyphs/${g.id}/messages`, { text: 'ajoute courses' });
  await settle(g.id);
  let state = (await call(aliceToken, 'GET', `/api/glyphs/${g.id}/messages`)).body;
  assert.equal(state.actions.length, 0, 'autonomous write ran without a card');
  const toolRow = db.get("SELECT content FROM messages WHERE glyph_id = ? AND role = 'tool'", g.id);
  assert.match(toolRow.content, /Courses/);

  script = [toolCall('calendar_delete', { id: 'ev1', title: 'Réunion' }), { content: 'Confirme la suppression.' }];
  await call(aliceToken, 'POST', `/api/glyphs/${g.id}/messages`, { text: 'supprime la réunion' });
  await settle(g.id);
  state = (await call(aliceToken, 'GET', `/api/glyphs/${g.id}/messages`)).body;
  assert.equal(state.actions.length, 1);
  assert.equal(state.actions[0].irreversible, true);
  script = [{ content: 'Très bien, je ne supprime rien.' }];
  await call(aliceToken, 'POST', `/api/actions/${state.actions[0].id}`, { approve: false });
  await settle(g.id);
  const refused = db.get('SELECT status FROM actions WHERE id = ?', state.actions[0].id);
  assert.equal(refused.status, 'refused');
});

test('tools of unconnected plugins are not offered; the system prompt carries the rules', async () => {
  const g = (await call(bobToken, 'GET', '/api/glyphs')).body.glyphs[0];
  await call(bobToken, 'PATCH', `/api/glyphs/${g.id}`, { model: 'fake::m1' });
  calls.length = 0; script = [{ content: 'Salut' }];
  await call(bobToken, 'POST', `/api/glyphs/${g.id}/messages`, { text: 'salut' });
  await settle(g.id);
  const names = calls[0].tools.map(t => t.function.name);
  assert.ok(!names.includes('gmail_send') && !names.includes('tasks_create'));
  assert.ok(names.includes('web_search') && names.includes('maps_route') && names.includes('schedule_message'));
  assert.match(calls[0].messages[0].content, /SUPERVISÉ/);
});

test('scheduled messages fire once and repeat correctly', async () => {
  const scheduler = require('../scheduler');
  const g = (await call(bobToken, 'GET', '/api/glyphs')).body.glyphs[0];
  db.run("INSERT INTO jobs (id, user_id, glyph_id, kind, payload, due_at, repeat, created_at) VALUES ('j_t1', ?, ?, 'message', ?, ?, 'daily', 0)", bob.id, g.id, JSON.stringify({ text: 'C’est l’heure de ta séance' }), Date.now() - 1000);
  scheduler.tick(); scheduler.tick();
  const msgs = db.all("SELECT * FROM messages WHERE glyph_id = ? AND content = 'C’est l’heure de ta séance'", g.id);
  assert.equal(msgs.length, 1);
  const job = db.get("SELECT * FROM jobs WHERE id = 'j_t1'");
  assert.ok(job.due_at > Date.now() + 23 * 3600000);
  const fri = new Date('2026-11-20T08:00:00'); // a Friday
  assert.equal(new Date(scheduler.nextDue(fri.getTime(), 'weekdays')).getDay(), 1);
});

test('a confirmed daily mail report reads Gmail and posts twice at 08:00 Paris across DST', async t => {
  const scheduler = require('../scheduler');
  const { createGlyph } = require('../index');
  const glyph = createGlyph(bob.id, { name: 'Rapport Gmail', mode: 'supervised', model: 'fake::m1' });
  const basePath = '/api/glyphs/' + glyph.id;
  const first = Date.parse('2027-03-27T08:00:00+01:00');
  const second = Date.parse('2027-03-28T08:00:00+02:00');
  t.mock.timers.enable({ apis: ['Date'], now: first - 60000 });
  google.saveTokens(bob.id, {
    access_token: 'test-gmail-access', expires_in: 3 * 86400, scope: 'https://www.googleapis.com/auth/gmail.modify',
  });
  const originalFetch = global.fetch;
  const gmail = [];
  let mailSubject = 'Planning du samedi';
  global.fetch = (input, opts) => {
    const url = new URL(input);
    if (url.hostname !== 'gmail.googleapis.com') return originalFetch(input, opts);
    gmail.push({ url, method: opts.method, auth: opts.headers.Authorization });
    return Promise.resolve(Response.json(url.pathname.endsWith('/messages')
      ? { messages: [{ id: 'mail1' }] }
      : { id: 'mail1', payload: { headers: [{ name: 'Subject', value: mailSubject }] } }));
  };
  t.after(() => { global.fetch = originalFetch; db.run('DELETE FROM google_tokens WHERE user_id = ?', bob.id); });

  const question = 'Je programme le mini-rapport Gmail tous les jours à 8 h ?';
  const instruction = 'Lis les mails des dernières 24 h et publie un mini rapport ici.';
  script = [toolCall('ask_user', { question, options: ['Oui', 'Non'] }), { content: '' }];
  assert.equal((await call(bobToken, 'POST', basePath + '/messages', { text: 'Chaque jour à 8 h, fais-moi un mini rapport de mes mails.' })).status, 201);
  await settle(glyph.id);
  assert.deepEqual((await call(bobToken, 'GET', basePath + '/jobs')).body.jobs, []);

  script = [toolCall('schedule_task', { at: '2027-03-27T08:00:00+01:00', repeat: 'daily', instruction }), { content: 'Rapport quotidien programmé.' }];
  assert.equal((await call(bobToken, 'POST', basePath + '/messages', { text: 'Oui', reply: { question } })).status, 201);
  await settle(glyph.id);
  const [job] = (await call(bobToken, 'GET', basePath + '/jobs')).body.jobs;
  assert.equal(job?.kind, 'run');
  assert.equal(job.at, first);
  assert.equal(job.timeZone, 'Europe/Paris');
  scheduler.tick();
  assert.equal(gmail.length, 0);

  for (const [due, subject] of [[first, 'Planning du samedi'], [second, 'Planning du dimanche']]) {
    mailSubject = subject;
    script = [
      request => {
        assert.match(request.messages[0].content, /consulte Gmail à chaque exécution/);
        assert.match(request.messages.at(-1).content, /\[Mission programmée\]/);
        return toolCall('gmail_search', { query: 'in:inbox newer_than:1d' });
      },
      request => {
        const result = request.messages.at(-1);
        assert.equal(result.role, 'tool');
        assert.match(result.content, new RegExp(subject));
        return { content: 'Mini-rapport : ' + subject };
      },
    ];
    t.mock.timers.setTime(due);
    scheduler.tick();
    scheduler.tick();
    await settle(glyph.id);
    const messages = (await call(bobToken, 'GET', basePath + '/messages')).body.messages;
    assert.equal(messages.filter(m => m.content === 'Mini-rapport : ' + subject).length, 1);
    const [nextJob] = (await call(bobToken, 'GET', basePath + '/jobs')).body.jobs;
    assert.equal(nextJob.at, due === first ? second : Date.parse('2027-03-29T08:00:00+02:00'));
  }
  assert.equal(gmail.length, 4);
  assert.ok(gmail.every(request => request.method === 'GET' && request.auth === 'Bearer test-gmail-access'));
  assert.equal(await call(bobToken, 'DELETE', '/api/jobs/' + job.id).then(r => r.status), 200);
});

test('web reader refuses internal addresses (metadata server, loopback)', async () => {
  await assert.rejects(web.assertPublic('http://169.254.169.254/computeMetadata/v1/'));
  await assert.rejects(web.assertPublic('http://metadata.google.internal/'));
  await assert.rejects(web.assertPublic('http://127.0.0.1:8787/'));
  assert.equal(web.privateAddress('8.8.8.8'), false);
});

test('model keys are sealed per user', () => {
  const row = db.get("SELECT data_enc FROM model_creds WHERE user_id = ? AND provider = 'fake'", alice.id);
  assert.ok(!row.data_enc.includes('placeholder'));
  assert.equal(require('../secrets').open(row.data_enc, `model:${bob.id}:fake`), null, 'Bob’s context cannot open Alice’s key');
  assert.ok(models.credentials(alice.id, 'fake'));
});

test('restart resumes a saved read and blocks an external write with an unknown outcome', async () => {
  const agent = require('../agent');
  const { createGlyph } = require('../index');
  const read = createGlyph(alice.id, { name: 'Reprise', model: 'fake::m1' });
  const unknown = createGlyph(alice.id, { name: 'Écriture interrompue', mode: 'autonomous', model: 'fake::m1' });
  const goal = agent.addMessage(alice.id, read.id, 'user', 'Consulte mes tâches.');
  const resume = agent.recordMission(alice.id, read.id, 'user', goal.id);
  const stop = agent.recordMission(alice.id, unknown.id, 'user');
  const call = toolCall('tasks_list', {}).tool_calls[0];
  agent.addMessage(alice.id, read.id, 'assistant', '', { tool_calls: [call] });
  db.run("UPDATE missions SET status = 'running', checkpoint = ? WHERE id = ?", JSON.stringify({ step: 1, calls: [call], goalId: goal.id }), resume);
  db.run("UPDATE missions SET status = 'running', checkpoint = ? WHERE id = ?", JSON.stringify({ inflight: { tool: 'tasks_create' } }), stop);
  const list = google.tasksList;
  let reads = 0;
  google.tasksList = async () => { reads++; return { items: [] }; };
  try {
    script = [{ content: 'Reprise terminée.' }];
    agent.recover();
    await settle(read.id);
    await settle(unknown.id);
    assert.equal(reads, 1);
    assert.equal(db.get('SELECT status FROM missions WHERE id = ?', resume).status, 'done');
    assert.equal(db.get('SELECT status FROM missions WHERE id = ?', stop).status, 'uncertain');
    assert.match(db.get("SELECT content FROM messages WHERE glyph_id = ? AND role = 'assistant'", unknown.id).content, /Vérifie le résultat/);
  } finally { google.tasksList = list; }
});

test('Gmail rules require confirmation and queue each matching email once', async () => {
  const agent = require('../agent');
  const tools = require('../tools');
  const inbox = require('../inbox');
  const { createGlyph } = require('../index');
  const glyph = createGlyph(alice.id, { name: 'Factures', mode: 'autonomous', model: 'fake::m1' });
  db.run("UPDATE google_tokens SET scopes = scopes || ' https://www.googleapis.com/auth/gmail.modify' WHERE user_id = ?", alice.id);
  const watch = tools.BY_NAME.watch_inbox;
  const original = google.gmailListIds;
  assert.equal(tools.needsConfirmation(watch, 'autonomous'), true);
  const rule = watch.run(alice.id, { query: 'from:factures@example.org subject:facture', instruction: 'Lis la facture.' }, { glyph });
  google.gmailListIds = async (userId, query) => {
    assert.equal(userId, alice.id);
    assert.match(query, /\(from:factures@example.org subject:facture\)/);
    return { messages: [{ id: 'mail1' }] };
  };
  try {
    for (let i = 0; i < 2; i++) {
      db.run('UPDATE inbox_rules SET cursor = ?, next_check = 0 WHERE id = ?', Math.floor(Date.now() / 1000) - 5, rule.id);
      await inbox.tick();
      await settle(glyph.id);
    }
    assert.equal(db.get("SELECT COUNT(*) n FROM missions WHERE glyph_id = ? AND reason = 'inbox'", glyph.id).n, 1);
    assert.equal((await call(bobToken, 'DELETE', '/api/jobs/' + rule.id)).status, 200);
    assert.ok(db.get('SELECT id FROM inbox_rules WHERE id = ?', rule.id));
    await call(aliceToken, 'DELETE', '/api/jobs/' + rule.id);
    assert.equal(db.get('SELECT id FROM inbox_rules WHERE id = ?', rule.id), undefined);
  } finally {
    google.gmailListIds = original;
    db.run("UPDATE google_tokens SET scopes = replace(scopes, ' https://www.googleapis.com/auth/gmail.modify', '') WHERE user_id = ?", alice.id);
  }
});

test('files of any format, pinned folders and the task list stay per account', async () => {
  const glyph = (await call(aliceToken, 'GET', '/api/glyphs')).body.glyphs[0];
  const upload = (token, name, data) => fetch(base + '/api/files', { method: 'POST', body: data,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) } }).then(r => r.json()).then(r => r.file);
  const note = await upload(aliceToken, 'projet/../../docs\\plan.md', 'Le code secret du plan est 4812.');
  assert.equal(note.name, 'projet/docs/plan.md', 'no way up or out of a folder path');
  assert.equal(note.mime, 'text/markdown');
  const blob = await upload(aliceToken, 'projet/data.bin', Buffer.from([0, 1, 2, 3]));
  const pinned = await call(aliceToken, 'POST', `/api/glyphs/${glyph.id}/pins`, { kind: 'folder', name: 'projet', files: [{ id: note.id }, { id: blob.id }] });
  assert.equal(pinned.status, 201);
  assert.equal(pinned.body.pins[0].files.length, 2);
  assert.equal((await call(bobToken, 'GET', `/api/glyphs/${glyph.id}/pins`)).status, 404);
  const bobs = (await call(bobToken, 'GET', '/api/glyphs')).body.glyphs[0];
  assert.equal((await call(bobToken, 'POST', `/api/glyphs/${bobs.id}/pins`, { files: [{ id: note.id }] })).status, 400, 'another account’s file cannot be pinned');

  calls.length = 0;
  script = [toolCall('read_attachment', { id: note.id }), toolCall('read_attachment', { id: blob.id }), { content: 'Lu.' }];
  await call(aliceToken, 'POST', `/api/glyphs/${glyph.id}/messages`, { text: 'Lis le plan épinglé' });
  await settle(glyph.id);
  assert.match(calls[0].messages[0].content, /Dossier « projet »/);
  assert.match(calls[1].messages.at(-1).content, /4812/);
  assert.match(calls[2].messages.at(-1).content, /"readable":false/);

  const tasks = (await call(aliceToken, 'GET', '/api/tasks')).body;
  const task = tasks.recent.find(t => t.prompt === 'Lis le plan épinglé');
  assert.equal(task.status, 'done');
  assert.deepEqual(task.steps.map(s => [s.tool, s.done, s.ok]), [['read_attachment', true, true], ['read_attachment', true, true]]);
  assert.equal(task.reply, 'Lu.');
  assert.ok(!(await call(bobToken, 'GET', '/api/tasks')).body.recent.some(t => t.id === task.id));
  assert.equal((await call(aliceToken, 'DELETE', `/api/tasks/${task.id}`)).status, 404, 'a finished task cannot be stopped');
  assert.equal((await call(aliceToken, 'DELETE', `/api/glyphs/${glyph.id}/pins/${pinned.body.pins[0].id}`)).body.pins.length, 0);
});
