'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CorrectionMemory } = require('../src/agent/correction-memory');
const { signature, sameError, errorExcerpt } = require('../src/agent/error-lessons');
const { workspaceServiceAction } = require('../src/services/workspace-services');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-lessons-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { dir, a: path.join(dir, 'alpha'), b: path.join(dir, 'beta'), m: new CorrectionMemory(dir) };
}
const ERROR = "TypeError: Cannot read properties of undefined (reading 'recorder')";
const run = (code, stderr = '', command = 'npm test', at = Date.now()) => ({ tool: 'run', at, input: { command }, text: JSON.stringify({ exit_code: code, stderr }), error: code !== 0 });
const edit = file => ({ tool: 'edit', at: Date.now(), input: { path: file }, text: '{}' });
const costly = [run(1, `${ERROR}\n    at C:\\alpha\\src\\voice.js:12:4`), edit('src/voice.js'), run(1, `${ERROR}\n    at C:\\alpha\\src\\voice.js:19:4`), edit('src/session.js'), run(0)];
const answer = { response: 'Le problème venait du fait que l’enregistreur était créé avant la session. \n\n**Mini rapport**\n- src/session.js : création après ouverture\n- npm test passe', toolResults: costly };

test('an error solved after several attempts is recorded by itself for the whole IDE', t => {
  const { a, b, m } = fixture(t);
  const saved = m.captureLesson('alice', a, 'la dictée plante', answer, { conversation: 'c1' });
  assert.equal(saved.kind, 'lesson');
  assert.equal(saved.status, 'verified');
  assert.equal(saved.attempts, 2);
  assert.match(saved.problem, /reading 'recorder'/);
  assert.match(saved.cause, /avant la session/);
  assert.match(saved.summary, /création après ouverture/);
  assert.deepEqual(saved.files, ['src/voice.js', 'src/session.js']);
  // Another project finds it without any sharing setting; another account never does.
  assert.match(m.recall('alice', b, "Cannot read properties of undefined reading 'recorder'"), /création après ouverture/);
  assert.equal(m.recall('alice', b, 'change la couleur du bouton'), '');
  assert.equal(m.list('bob', b, 'recorder').length, 0);
});

test('an easy fix, a search without result and a flaky check are not lessons', t => {
  const { a, m } = fixture(t);
  const none = toolResults => assert.equal(m.captureLesson('alice', a, 'x', { response: 'ok', toolResults }), null);
  none([run(1, ERROR), edit('a.js'), run(0)]);
  none([run(1, '', 'rg introuvable src'), edit('a.js'), run(1, '', 'rg introuvable src'), edit('b.js'), run(0, '', 'rg introuvable src')]);
  none([run(1, ERROR), run(1, ERROR), run(1, ERROR), run(0)]);
  none([run(1, ERROR), edit('a.js'), run(1, ERROR), edit('b.js'), run(1, ERROR)]);
});

test('attempts are counted across the turns of a conversation', t => {
  const { a, m } = fixture(t);
  const turn = (toolResults, conversation = 'c1') => m.captureLesson('alice', a, 'ça plante encore', { response: 'Corrigé.', toolResults }, { conversation });
  assert.equal(turn([run(1, ERROR), edit('a.js'), run(1, ERROR)]), null);
  assert.equal(turn([run(0)], 'another'), null);
  const saved = turn([edit('b.js'), run(0)]);
  assert.equal(saved.attempts, 2);
  assert.deepEqual(saved.files, ['a.js', 'b.js']);
  assert.equal(turn([run(0)]), null, 'a solved error is not counted again');
});

test('the same error met again updates its record instead of adding one', t => {
  const { a, b, m } = fixture(t);
  m.captureLesson('alice', a, 'dictée', answer);
  const again = m.captureLesson('alice', b, 'dictée', { ...answer, toolResults: costly.map(tool => ({ ...tool, text: tool.text.replace(/alpha/g, 'beta').replace(/:12:/g, ':88:') })) });
  assert.equal(again.occurrences, 2);
  assert.deepEqual(again.projects, ['alpha', 'beta']);
  assert.equal(m.list('alice', null).length, 1);
});

test('the words written by the AI during the turn are kept and completed', t => {
  const { a, m } = fixture(t);
  const since = Date.now() - 1000;
  const context = { user: { id: 'alice' }, root: a, projectRoot: a };
  const memory = { list: () => [], save: () => { throw new Error('not a project fact'); } };
  const act = input => workspaceServiceAction(context, { action: 'memory', input }, { memory, corrections: m });
  assert.match(act({ action: 'save', kind: 'lesson', error: ERROR, cause: 'Ordre de création', solution: 'Créer après open()' }).summary, /mémoire globale/);
  const saved = m.captureLesson('alice', a, 'dictée', answer, { since });
  assert.equal(saved.cause, 'Ordre de création');
  assert.equal(saved.summary, 'Créer après open()');
  assert.equal(saved.attempts, 2);
  assert.equal(saved.status, 'verified');
  assert.equal(saved.occurrences, 1);
  const found = act({ action: 'search', query: 'undefined reading recorder' });
  assert.equal(found.solvedErrors.length, 1);
  assert.throws(() => act({ action: 'save', kind: 'lesson', error: ERROR }), /input\.solution/);
});

test('switched off, globally or for a project, nothing is recorded or recalled; secrets never are', t => {
  const { a, b, m } = fixture(t);
  m.settings('alice', null, { enabled: false });
  assert.equal(m.captureLesson('alice', a, 'x', answer), null);
  m.settings('alice', null, { enabled: true });
  m.settings('alice', a, { enabled: false });
  assert.equal(m.captureLesson('alice', a, 'x', answer), null);
  const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
  const saved = m.captureLesson('alice', b, `clé ${secret}`, { response: `Cause : la clé ${secret} était absente du fichier.`, toolResults: costly });
  assert.doesNotMatch(JSON.stringify(saved), /abcdefghijklmnop/);
});

test('error signatures ignore paths and numbers, and tell errors apart', () => {
  assert.ok(sameError(signature(`${ERROR} at /home/a/x.js:1:2`), signature(`${ERROR} at C:\\b\\y.js:99:7`)));
  assert.ok(!sameError(signature(ERROR), signature('error[E0308]: mismatched types expected u32 found String')));
  assert.equal(errorExcerpt('Traceback (most recent call last):\n  File "a.py", line 3\nValueError: bad scene\n'), 'ValueError: bad scene');
});
