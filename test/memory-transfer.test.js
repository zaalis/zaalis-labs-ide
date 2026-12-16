'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Loads interface/script/memory-transfer.js without a page: only its pure
// helpers (parse, export, prompt) are exercised here.
function load(language = 'fr') {
  const window = {};
  const context = {
    window, state: { language },
    document: { readyState: 'complete', querySelector: () => null, addEventListener() {} },
    console, Date, URL, Blob: class {}, navigator: {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'interface', 'script', 'memory-transfer.js'), 'utf8'), context);
  // Values built inside the vm realm are copied out so deepEqual compares data.
  const api = window.ZaalisMemoryTransfer;
  return { ...api, parseImport: raw => JSON.parse(JSON.stringify(api.parseImport(raw))) };
}

test('an answer from another assistant becomes one memory per fact, secrets excluded', () => {
  const { parseImport } = load();
  const answer = [
    'Voici :', '```markdown',
    '## 1. Consignes de réponse — ton, format',
    '- [2026-03-02] Réponds toujours en français.',
    '* [inconnue] Pas d’emoji.',
    '## Environnement technique',
    '1. Utilise Rust et Node.js',
    '- Mon mot de passe est hunter2',
    '- Clé : sk-abcdefghijklmnop1234',
    '## Personnes',
    '- aucun',
    '```', 'La liste est complète.',
  ].join('\n');
  const entries = parseImport(answer);
  const kept = entries.filter(entry => !entry.skipped);
  assert.deepEqual(kept.map(entry => [entry.category, entry.date, entry.fact]), [
    ['Consignes de réponse', '2026-03-02', 'Réponds toujours en français.'],
    ['Consignes de réponse', '', 'Pas d’emoji.'],
    ['Environnement technique', '', 'Utilise Rust et Node.js'],
  ]);
  assert.equal(entries.filter(entry => entry.skipped).length, 2);
});

test('a plain list without code block or headings is still read', () => {
  const { parseImport } = load();
  assert.deepEqual(parseImport('- Préfère PowerShell\n- Travaille sur Windows 11').map(entry => entry.fact), ['Préfère PowerShell', 'Travaille sur Windows 11']);
  assert.deepEqual(parseImport('Je ne sais rien de vous.'), []);
});

test('the export is a self-explaining prompt, grouped by scope, without secrets', () => {
  const { exportDocument } = load();
  const now = Date.parse('2026-11-20T10:00:00Z');
  const doc = exportDocument([
    { id: '1', title: 'Langue', content: 'Répondre en français.', tags: ['préférence'], root: null, updatedAt: now },
    { id: '2', title: 'Build', content: 'npm run build:rust puis build:server.', tags: [], root: 'C:\\projets\\zaalis', updatedAt: now },
    { id: '3', title: 'Clé', content: 'Ma clé API est sk-abcdefghijklmnop', tags: [], root: null, updatedAt: now },
    { id: '4', title: 'Pas d’emoji.', content: 'Pas d’emoji.', tags: ['import', 'date:2026-03-02'], root: null, updatedAt: now },
  ]);
  assert.match(doc, /^# Mémoire exportée de Zaalis IDE/);
  assert.match(doc, /## Consignes pour l’assistant qui reçoit ce document/);
  assert.match(doc, /## Mémoire générale \(tous projets\)[\s\S]*### Langue/);
  assert.match(doc, /## Projet : zaalis[\s\S]*npm run build:rust/);
  assert.doesNotMatch(doc, /sk-abcdef/);
  assert.match(doc, /1 entrée\(s\) écartée\(s\)/);
  // An imported memory keeps its original date and is not printed twice.
  assert.match(doc, /### Pas d’emoji\.\n_2026-03-02 · import_\n/);
  assert.equal(doc.split('Pas d’emoji.').length - 1, 1);
});

test('the extraction prompt asks for the exact format the importer reads', () => {
  for (const language of ['fr', 'en']) {
    const { extractionPrompt, parseImport } = load(language);
    const prompt = extractionPrompt();
    assert.match(prompt, language === 'fr' ? /## Catégorie\n- \[AAAA-MM-JJ\]/ : /## Category\n- \[YYYY-MM-DD\]/);
    assert.match(prompt, language === 'fr' ? /mot de passe/ : /passwords/);
    // The example lines of the prompt itself parse as one entry.
    assert.equal(parseImport(prompt.split('\n').slice(4, 6).join('\n')).length, 1);
  }
});
