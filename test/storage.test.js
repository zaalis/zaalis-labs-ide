'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ConversationStore } = require('../src/services/conversation-store');
const { safeKey } = require('../src/services/json-store');
const { openStorage, exportJson, JsonStorage, SqliteStorage, DATABASE, BACKUP, JSON_BACKUP } = require('../src/services/storage');

const conversation = (id, extra = {}) => ({ id, title: `Titre ${id} é ☕`, messages: [{ type: 'user', text: 'Bonjour\n« test »' }], apiHistory: [], ...extra });
const USERS = [{ id: 'u1', email: 'a@zaalis.local', apiKeys: { openai: 'chiffré' } }, { id: 'u2', email: 'b@zaalis.local' }];

function folder(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-storage-')), opened = [], reports = [];
  t.after(() => { for (const storage of opened) storage.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const open = options => { const storage = openStorage(directory, { report: (code, message) => reports.push({ code, message }), ...options }); opened.push(storage); return storage; };
  return { directory, open, opened, reports, codes: () => reports.map(item => item.code), at: (...name) => path.join(directory, ...name) };
}
// What a former version left: two accounts, the single-chat file of an early
// version, a deleted conversation, and old entries without a usable id.
function former(f) {
  fs.mkdirSync(f.at('chats'), { recursive: true });
  const write = (name, value) => fs.writeFileSync(f.at(...name), JSON.stringify(value, null, 2));
  const lists = { chat: [conversation('a'), conversation('b', { status: 'running' }), { title: 'sans identifiant' }, conversation('a', { title: 'doublon' })],
    agents: [conversation('team')], legacy: [conversation('ancienne')] };
  write(['users.json'], USERS);
  write(['chats', 'u1__chat.json'], lists.chat); write(['chats', 'u1__agents.json'], lists.agents); write(['chats', 'u2.json'], lists.legacy);
  write(['chats', `${safeKey('u1')}__chat.deleted.json`], ['effacée']);
  return lists;
}

test('the former files are imported whole, kept aside, and never read again', t => {
  const f = folder(t), lists = former(f), storage = f.open();
  assert.equal(storage.kind, 'sqlite');
  assert.deepEqual(storage.readUsers(), USERS);
  assert.deepEqual(storage.readConversations('u1', 'chat'), lists.chat);
  assert.deepEqual(storage.readConversations('u1', 'agents'), lists.agents);
  assert.deepEqual(storage.readConversations('u2', 'chat'), lists.legacy);
  assert.deepEqual(storage.deletedIds('u1', 'chat'), ['effacée']);
  assert.equal(fs.existsSync(f.at('users.json')), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.at(JSON_BACKUP, 'users.json'), 'utf8')), USERS);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.at(JSON_BACKUP, 'chats', 'u1__chat.json'), 'utf8')), lists.chat);
  storage.writeUsers([USERS[0]]); storage.close();
  assert.equal(f.open().readUsers().length, 1);
  assert.deepEqual(f.reports, []);
});

test('an import interrupted at any point leaves the original files in charge, and the next start succeeds', t => {
  const f = folder(t), lists = former(f);
  const first = f.open({ beforeCommit: () => { throw Error('disque plein'); } });
  assert.equal(first.kind, 'json');
  assert.deepEqual(first.readUsers(), USERS); assert.deepEqual(first.readConversations('u1', 'chat'), lists.chat);
  assert.deepEqual(f.codes(), ['import_failed']); assert.equal(fs.existsSync(f.at(DATABASE)), false);
  // The process dies in the middle: nothing is cleaned up.
  const script = `require(${JSON.stringify(require.resolve('../src/services/storage'))}).openStorage(process.argv[1], { beforeCommit: () => process.kill(process.pid, 'SIGKILL') })`;
  assert.notEqual(spawnSync(process.execPath, ['-e', script, f.directory]).status, 0);
  assert.ok(fs.existsSync(f.at('zaalis.db.import')), 'la base inachevée est restée'); assert.ok(fs.existsSync(f.at('users.json')));
  const storage = f.open();
  assert.equal(storage.kind, 'sqlite'); assert.deepEqual(storage.readUsers(), USERS); assert.deepEqual(storage.readConversations('u1', 'chat'), lists.chat);
  assert.equal(fs.existsSync(f.at('zaalis.db.import')), false);
});

test('a start interrupted just after the import finishes putting the files away', t => {
  const f = folder(t); former(f); f.open().close();
  fs.renameSync(f.at(JSON_BACKUP, 'chats', 'u1__chat.json'), f.at('chats', 'u1__chat.json'));
  const storage = f.open();
  assert.equal(storage.readConversations('u1', 'chat').length, 4);
  assert.deepEqual(fs.readdirSync(f.at('chats')), []);
});

test('damaged former files: accounts are set aside instead of overwritten, one bad history does not block the others', t => {
  const f = folder(t); former(f);
  fs.writeFileSync(f.at('users.json'), '[{"id":"u1","email'); fs.writeFileSync(f.at('chats', 'u1__agents.json'), '[{');
  const storage = f.open();
  assert.deepEqual(storage.readUsers(), []);
  const aside = fs.readdirSync(f.directory).find(name => name.startsWith('users.json.illisible-'));
  assert.equal(fs.readFileSync(f.at(aside), 'utf8'), '[{"id":"u1","email');
  assert.equal(storage.readConversations('u1', 'chat').length, 4); assert.deepEqual(storage.readConversations('u1', 'agents'), []);
  assert.equal(fs.readFileSync(f.at(JSON_BACKUP, 'chats', 'u1__agents.json'), 'utf8'), '[{');
  assert.deepEqual(f.codes().sort(), ['conversations_unreadable', 'users_unreadable']);
});

test('a damaged database is set aside and the daily copy takes over', t => {
  const f = folder(t); former(f); let storage = f.open();
  storage.putConversation('u1', 'chat', conversation('après import'));
  assert.equal(storage.backup(), true); assert.equal(storage.backup(), false, 'une seule copie par jour');
  storage.close(); fs.writeFileSync(f.at(DATABASE), 'plus une base de données'.repeat(500));
  storage = f.open();
  assert.equal(storage.getConversation('u1', 'chat', 'après import').id, 'après import'); assert.deepEqual(storage.readUsers(), USERS);
  assert.deepEqual(f.codes(), ['database_damaged']);
  // No copy either: what the import had kept is better than nothing.
  storage.close(); fs.rmSync(f.at(BACKUP)); fs.writeFileSync(f.at(DATABASE), 'encore abîmée'.repeat(500));
  storage = f.open(); assert.deepEqual(storage.readUsers(), USERS); assert.equal(storage.readConversations('u1', 'chat').length, 4);
});

test('pages damaged inside the file are found at startup', t => {
  const f = folder(t); let storage = f.open();
  for (let i = 0; i < 200; i++) storage.putConversation('u1', 'chat', conversation(`c${i}`, { text: 'x'.repeat(3000) }));
  storage.backup(); storage.close();
  const bytes = fs.readFileSync(f.at(DATABASE)); bytes.fill(0x5a, 40960, 40960 + 200000); fs.writeFileSync(f.at(DATABASE), bytes);
  storage = f.open(); assert.equal(storage.readConversations('u1', 'chat').length, 200); assert.deepEqual(f.codes(), ['database_damaged']);
});

test('a database that cannot be opened stops the start instead of showing no accounts', t => {
  const f = folder(t); fs.mkdirSync(f.at(DATABASE));
  assert.throws(() => f.open(), /ne s’ouvre pas/);
});

test('exporting gives back files the former version reads', t => {
  const f = folder(t), lists = former(f), storage = f.open(), target = f.at('export');
  assert.deepEqual(exportJson(storage, target), { users: 2, conversations: 6 });
  const back = new JsonStorage(target);
  assert.deepEqual(back.readUsers(), USERS); assert.deepEqual(back.readConversations('u1', 'chat'), lists.chat); assert.deepEqual(back.deletedIds('u1', 'chat'), ['effacée']);
  assert.throws(() => exportJson(storage, target), /déjà des comptes/);
});

test('two processes see each other’s accounts', t => {
  const f = folder(t), one = f.open(), two = new SqliteStorage(f.at(DATABASE));
  f.opened.push(two);
  assert.deepEqual(two.readUsers(), []); one.writeUsers(USERS);
  assert.deepEqual(two.readUsers(), USERS); assert.equal(two.readUsers(), two.readUsers(), 'pas de relecture sans changement');
});

test('a failed save changes nothing', t => {
  const f = folder(t), storage = f.open(); storage.writeConversations('u1', 'chat', [conversation('a'), conversation('b')]);
  const loop = conversation('c'); loop.self = loop;
  assert.throws(() => storage.writeConversations('u1', 'chat', [conversation('z'), loop]));
  assert.deepEqual(storage.readConversations('u1', 'chat').map(item => item.id), ['a', 'b']);
});

for (const kind of ['json', 'sqlite']) test(`conversations behave the same over ${kind}`, t => {
  const f = folder(t), storage = kind === 'json' ? new JsonStorage(f.directory) : f.open(), store = new ConversationStore({ storage });
  store.create('u1', { title: 'Une' }, 'un'); store.create('u1', { title: 'Deux' }, 'deux'); store.create('u2', {}, 'un');
  store.update('u1', 'un', { title: 'Renommée', pinned: true });
  store.beginTurn('u1', 'deux', 'chat', { message: 'salut', persistTurn: true }, 'tour');
  assert.throws(() => store.remove('u1', 'deux'), /en cours/);
  store.recoverInterrupted(); assert.equal(store.find('u1', 'deux').status, 'interrupted'); assert.equal(store.find('u1', 'deux').messages[0].text, 'salut');
  const branch = store.fork('u1', 'deux'); assert.equal(branch.parentId, 'deux'); assert.equal(branch.messages.length, 1);
  store.remove('u1', 'un'); assert.throws(() => store.find('u1', 'un'), /introuvable/); assert.throws(() => store.ensure('u1', 'un'), /supprimée/);
  // A window that has not seen the deletion must not bring it back.
  assert.deepEqual(store.mergeLegacy('u1', 'chat', [conversation('un'), conversation('neuve')]).map(item => item.id), ['neuve', 'deux', branch.id]);
  assert.deepEqual(store.read('u1').map(item => item.id), ['neuve', 'deux', branch.id]);
  assert.equal(store.find('u2', 'un').id, 'un'); assert.equal(store.list('u1', { q: 'salut' }).total, 2);
});
