'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { SkillsStore, REVERSE_SKILL } = require('../src/agent/skills-store');

test('skills import, precedence, activation and account isolation', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'zaalis-skills-'));
  t.after(() => fs.rmSync(temp,{recursive:true,force:true}));
  const store = new SkillsStore(temp);
  const project = path.join(temp,'project'); fs.mkdirSync(project);
  assert.equal(store.get('a',project,'revers').instructions,REVERSE_SKILL);
  store.import('a', "---\r\nname: 'review'\r\ndescription: Personal\r\n---\r\n# Steps");
  assert.equal(store.get('a',project,'review').description,'Personal');
  assert.throws(() => store.get('b',project,'review'),/introuvable/);
  const override = path.join(project,'.zaalis','skills','review'); fs.mkdirSync(override,{recursive:true});
  fs.writeFileSync(path.join(override,'SKILL.md'),'---\nname: review\ndescription: Project\n---\n# Steps');
  assert.equal(store.get('a',project,'review').description,'Project');
  const before = store.revision('a',project);
  store.toggle('a','review',false,project);
  assert.notEqual(store.revision('a',project),before);
  assert.throws(() => store.get('a',project,'review'),/désactivée/);
  assert.equal(store.get('b',project,'review').enabled,true);
  store.toggle('a','review',true,project);
  assert.equal(store.get('a',project,'review').enabled,true);
  for (const name of ['../escape','..','revers','x/y','']) assert.throws(() => store.import('a',`---\nname: ${name}\n---\n# Steps`));
  assert.throws(() => store.import('a','x'.repeat(262145)),/256/);
  assert.throws(() => store.import('a','---\nname: review\n---\n# Duplicate'),/existe/);
  assert.throws(() => store.toggle('a','review','yes',project),/invalide/);
});

test('skill roots reject filesystem links instead of writing outside the library', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'zaalis-skills-links-'));
  t.after(() => fs.rmSync(temp,{recursive:true,force:true}));
  const store = new SkillsStore(temp); store.ensure('a');
  const outside = path.join(temp,'outside'); fs.mkdirSync(outside);
  fs.symlinkSync(outside,path.join(store.directory('a'),'skills','linked'),'junction');
  assert.throws(() => store.import('a','---\nname: linked\n---\n# Forbidden'),/symbolique/);
  assert.equal(fs.existsSync(path.join(outside,'SKILL.md')),false);
});

const skillText = (name, body = '# Pas') => `---\nname: ${name}\ndescription: Une skill de test\n---\n${body}\n`;
function skillsSandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-skill-install-')), store = new SkillsStore(path.join(root, 'data'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (rel, content) => { const file = path.join(root, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file; };
  return { root, store, write, listed: () => store.list('u').skills.filter(skill => skill.scope === 'user') };
}

test('a failed update keeps the skill that worked, and one bad skill does not stop the others', async t => {
  const { root, store, write, listed } = skillsSandbox(t), source = path.join(root, 'src');
  write('src/a/SKILL.md', skillText('a', 'un')); fs.chmodSync(write('src/a/run.sh', '#!/bin/sh'), 0o755); write('src/b/SKILL.md', skillText('b'));
  assert.deepEqual((await store.install('u', source)).installed.map(skill => skill.name).sort(), ['a', 'b']);
  const dir = listed().find(skill => skill.name === 'a').directory;
  if (process.platform !== 'win32') assert.ok(fs.statSync(path.join(dir, 'run.sh')).mode & 0o100, 'scripts stay executable');
  write('src/a/SKILL.md', skillText('a', 'deux')); write('src/b/SKILL.md', 'x'.repeat(300 * 1024));
  const outcome = await store.install('u', source);
  assert.deepEqual([outcome.installed.map(skill => skill.name), outcome.failed.map(item => item.name)], [['a'], ['b']]);
  assert.match(listed().find(skill => skill.name === 'a').instructions, /deux/); assert.match(listed().find(skill => skill.name === 'b').instructions, /Pas/);
  const rename = fs.renameSync; fs.renameSync = (from, to) => { if (/\.part-/.test(from)) throw Object.assign(new Error('disque plein'), { code: 'ENOSPC' }); return rename(from, to); };
  try { await assert.rejects(store.install('u', path.join(source, 'a')), /disque plein/); } finally { fs.renameSync = rename; }
  assert.match(listed().find(skill => skill.name === 'a').instructions, /deux/);
  assert.deepEqual(fs.readdirSync(path.dirname(dir)).filter(name => /\.(part|old)-/.test(name)), []);
});

test('a badly named or unreadable skill is corrected or reported, never fatal', async t => {
  const { root, store, write, listed } = skillsSandbox(t);
  write('src/Ma Skill/SKILL.md', '\uFEFF' + skillText('Ma belle skill !'));
  assert.deepEqual((await store.install('u', path.join(root, 'src'))).installed.map(skill => skill.name), ['ma-skill']);
  const [skill] = listed().filter(item => item.origin === 'installed'); assert.match(skill.instructions, /^---\nname: ma-skill\n/);
  const personal = path.dirname(skill.directory);
  fs.mkdirSync(path.join(personal, 'cassee', 'SKILL.md'), { recursive: true }); fs.mkdirSync(path.join(personal, 'x.part-1-2')); fs.writeFileSync(path.join(personal, 'x.part-1-2', 'SKILL.md'), skillText('x'));
  const { skills, warnings } = store.list('u'); assert.ok(skills.some(item => item.name === 'ma-skill') && !skills.some(item => item.name === 'x')); assert.ok(warnings.some(text => text.includes('cassee')));
});

test('GitHub: private files through the API, an expired sign-in, and a repository too large to list', async t => {
  const { store } = skillsSandbox(t), real = globalThis.fetch, calls = []; t.after(() => { globalThis.fetch = real; });
  let expired = false;
  globalThis.fetch = async (url, { headers }) => {
    const at = decodeURIComponent(String(url)); calls.push([at, headers.Authorization || '']);
    if (expired && headers.Authorization) return new Response('{}', { status: 401 });
    if (at.includes('/git/trees/HEAD:skills/pdf')) return Response.json({ sha: 'sub', tree: [{ type: 'blob', path: 'SKILL.md', sha: 'b1', size: 10, mode: '100644' }, { type: 'blob', path: 'run.py', sha: 'b2', size: 3, mode: '100755' }] });
    if (at.includes('/git/trees/HEAD')) return Response.json({ sha: 'c0', truncated: true, tree: [{ type: 'blob', path: 'README.md' }] });
    if (at.endsWith('/git/blobs/b1') || at.endsWith('/c0/skills/pdf/SKILL.md')) return new Response(skillText('pdf'));
    if (at.endsWith('/git/blobs/b2') || at.endsWith('/c0/skills/pdf/run.py')) return new Response('ok');
    return new Response('', { status: 404 });
  };
  assert.equal((await store.install('u', 'acme/tools/skills/pdf', { token: 'jeton' })).installed[0].files, 2);
  assert.ok(calls.every(([url, auth]) => url.startsWith('https://api.github.com/') && auth === 'Bearer jeton'));
  calls.length = 0; expired = true;
  assert.equal((await store.install('u', 'acme/tools/skills/pdf', { token: 'vieux' })).installed.length, 1);
  calls.length = 0; expired = false;
  assert.equal((await store.install('u', 'acme/tools/skills/pdf')).installed.length, 1);
  assert.ok(calls.some(([url]) => url.startsWith('https://raw.githubusercontent.com/')) && calls.every(([, auth]) => !auth));
});
