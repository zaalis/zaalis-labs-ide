// @ts-check
'use strict';

// Accounts and conversations on disk.
//
// They live in one SQLite database, <data>/zaalis.db. Each conversation is a
// row, so saving a message writes that conversation and not the whole history.
// JsonStorage has the same methods over the former files: it reads them for the
// import, and stays in use when the import could not be completed.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readJson, writeJson, safeKey, fail } = require('./json-store');

const DATABASE = 'zaalis.db';
const BACKUP = 'zaalis.db.sauvegarde';
const JSON_BACKUP = 'sauvegarde-json';
const JSON_BACKUP_DAYS = 30;
const DAY = 86400000;
const CHAT_FILE = /^(.+)__(chat|agents)\.json$/;
const DELETED_FILE = /^([0-9a-f]{40})__(chat|agents)\.deleted\.json$/;
const UNFINISHED = ['running', 'waiting'];
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const noReport = (_code, _message) => {};

// node:sqlite prints an "experimental" warning on every start.
function loadSqlite() {
  const emit = process.emitWarning;
  process.emitWarning = () => {};
  try { return require('node:sqlite'); } finally { process.emitWarning = emit; }
}

class JsonStorage {
  constructor(directory, { report = noReport } = {}) {
    this.kind = 'json';
    this.directory = directory;
    this.report = report;
    this.usersFile = path.join(directory, 'users.json');
    this.chats = path.join(directory, 'chats');
    this.users = null;
    this.usersStamp = '';
  }

  // Read on every authenticated request: parsed again only when it changed.
  readUsers() {
    let stat;
    try { stat = fs.statSync(this.usersFile); }
    catch (error) { if (error.code === 'ENOENT') return []; if (this.users) return this.users; throw error; }
    const now = `${stat.mtimeMs}:${stat.size}`;
    if (this.users && now === this.usersStamp) return this.users;
    let value;
    try { value = readJson(this.usersFile, []); }
    catch (error) {
      if (!(error instanceof SyntaxError)) { if (this.users) return this.users; throw error; }
      // An unreadable file is never overwritten by the next account created.
      const aside = `${this.usersFile}.illisible-${stamp()}`;
      fs.renameSync(this.usersFile, aside);
      this.report('users_unreadable', `Le fichier des comptes est endommagé. Il a été mis de côté : ${aside}`);
      return [];
    }
    this.users = Array.isArray(value) ? value : [value];
    this.usersStamp = now;
    return this.users;
  }
  writeUsers(users) {
    writeJson(this.usersFile, users);
    const stat = fs.statSync(this.usersFile);
    this.users = users; this.usersStamp = `${stat.mtimeMs}:${stat.size}`;
  }

  chatFile(user, kind) { return path.join(this.chats, `${user}__${kind}.json`); }
  // Older versions stored the single chat as "<id>.json".
  sourceFile(user, kind) {
    const file = this.chatFile(user, kind), legacy = path.join(this.chats, `${user}.json`);
    return kind === 'chat' && !fs.existsSync(file) && fs.existsSync(legacy) ? legacy : file;
  }
  readConversations(user, kind) {
    const list = readJson(this.sourceFile(user, kind), []);
    if (!Array.isArray(list)) throw fail('Historique de conversations invalide.', 500);
    return list;
  }
  writeConversations(user, kind, list) { writeJson(this.chatFile(user, kind), list); }
  getConversation(user, kind, id) { return this.readConversations(user, kind).find(item => item.id === id) || null; }
  putConversation(user, kind, conversation) {
    const list = this.readConversations(user, kind), index = list.findIndex(item => item.id === conversation.id);
    if (index < 0) list.push(conversation); else list[index] = conversation;
    this.writeConversations(user, kind, list);
  }
  deletedFile(user, kind) { return path.join(this.chats, `${safeKey(user)}__${kind}.deleted.json`); }
  deletedIds(user, kind) { return readJson(this.deletedFile(user, kind), []); }
  deleteConversation(user, kind, id) {
    writeJson(this.deletedFile(user, kind), [...new Set([...this.deletedIds(user, kind), id])]);
    this.writeConversations(user, kind, this.readConversations(user, kind).filter(item => item.id !== id));
  }
  owners() {
    let names = [];
    try { names = fs.readdirSync(this.chats); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const found = new Map();
    for (const name of names) {
      const match = CHAT_FILE.exec(name);
      if (match) found.set(name, { user: match[1], kind: match[2] });
      else if (/^[^_].*\.json$/.test(name) && !name.includes('__') && !names.includes(name.replace(/\.json$/, '__chat.json'))) found.set(name, { user: name.slice(0, -5), kind: 'chat' });
    }
    return [...found.values()];
  }
  unfinishedConversations() {
    const found = [];
    for (const { user, kind } of this.owners()) {
      let list;
      try { list = this.readConversations(user, kind); }
      catch (error) { this.report('conversations_unreadable', `Historique illisible (${path.basename(this.sourceFile(user, kind))}) : ${error.message}`); continue; }
      for (const conversation of list) if (UNFINISHED.includes(conversation?.status)) found.push({ user, kind, conversation });
    }
    return found;
  }
  backup() { return false; }
  close() {}
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS users (key TEXT PRIMARY KEY, position INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS conversations (
    user TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, position INTEGER NOT NULL,
    status TEXT, digest TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (user, kind, key));
  CREATE INDEX IF NOT EXISTS unfinished ON conversations (status) WHERE status IN ('running', 'waiting');
  CREATE TABLE IF NOT EXISTS deleted (owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (owner, kind, id)) WITHOUT ROWID;
`;
const digest = text => crypto.createHash('sha1').update(text).digest('hex');
// Rows are keyed by id. An old entry without one, or sharing one, keeps its place.
function keyed(list) {
  const seen = new Set();
  return list.map((item, position) => {
    let key = typeof item?.id === 'string' ? `i:${item.id}` : `n:${position}`;
    if (seen.has(key)) key = `n:${position}`;
    seen.add(key);
    return { key, position, item, data: JSON.stringify(item === undefined ? null : item) };
  });
}

class SqliteStorage {
  constructor(file, { create = false } = {}) {
    this.kind = 'sqlite';
    this.file = file;
    if (!create && !fs.existsSync(file)) throw Object.assign(Error(`Base introuvable : ${file}`), { code: 'ENOENT' });
    const { DatabaseSync } = loadSqlite();
    this.db = new DatabaseSync(file);
    this.statements = new Map();
    try {
      this.db.exec('PRAGMA busy_timeout = 5000');
      if (this.sql('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw Object.assign(Error('Contrôle d’intégrité en échec.'), { damaged: true });
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;');
      this.db.exec(SCHEMA);
      if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    } catch (error) { this.close(); throw error; }
    this.users = null;
    this.version = -1;
  }

  sql(text) {
    if (!this.statements.has(text)) this.statements.set(text, this.db.prepare(text));
    return /** @type {any} */ (this.statements.get(text));
  }
  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = work(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  // data_version changes when another process wrote to the database.
  readUsers() {
    const version = this.sql('PRAGMA data_version').get().data_version;
    if (!this.users || version !== this.version) {
      this.users = this.sql('SELECT data FROM users ORDER BY position').all().map(row => JSON.parse(row.data));
      this.version = version;
    }
    return this.users;
  }
  writeUsers(users) {
    this.transaction(() => {
      const before = new Map(this.sql('SELECT key, position, data FROM users').all().map(row => [row.key, row]));
      for (const { key, position, data } of keyed(users)) {
        const old = before.get(key); before.delete(key);
        if (!old || old.data !== data || old.position !== position) this.sql('INSERT OR REPLACE INTO users (key, position, data) VALUES (?, ?, ?)').run(key, position, data);
      }
      for (const key of before.keys()) this.sql('DELETE FROM users WHERE key = ?').run(key);
    });
    this.users = users;
  }

  readConversations(user, kind) {
    return this.sql('SELECT data FROM conversations WHERE user = ? AND kind = ? ORDER BY position').all(user, kind).map(row => JSON.parse(row.data));
  }
  save(user, kind, { key, position, item, data }) {
    this.sql('INSERT OR REPLACE INTO conversations (user, kind, key, position, status, digest, data) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(user, kind, key, position, typeof item?.status === 'string' ? item.status : null, digest(data), data);
  }
  writeRows(user, kind, list) {
    const before = new Map(this.sql('SELECT key, position, digest FROM conversations WHERE user = ? AND kind = ?').all(user, kind).map(row => [row.key, row]));
    for (const row of keyed(list)) {
      const old = before.get(row.key); before.delete(row.key);
      if (!old || old.digest !== digest(row.data)) this.save(user, kind, row);
      else if (old.position !== row.position) this.sql('UPDATE conversations SET position = ? WHERE user = ? AND kind = ? AND key = ?').run(row.position, user, kind, row.key);
    }
    for (const key of before.keys()) this.sql('DELETE FROM conversations WHERE user = ? AND kind = ? AND key = ?').run(user, kind, key);
  }
  writeConversations(user, kind, list) { this.transaction(() => this.writeRows(user, kind, list)); }
  getConversation(user, kind, id) {
    const row = this.sql('SELECT data FROM conversations WHERE user = ? AND kind = ? AND key = ?').get(user, kind, `i:${id}`);
    return row ? JSON.parse(row.data) : null;
  }
  putConversation(user, kind, conversation) {
    this.transaction(() => {
      const key = `i:${conversation.id}`;
      const place = this.sql('SELECT position FROM conversations WHERE user = ? AND kind = ? AND key = ?').get(user, kind, key)
        || this.sql('SELECT COALESCE(MAX(position) + 1, 0) AS position FROM conversations WHERE user = ? AND kind = ?').get(user, kind);
      this.save(user, kind, { key, position: place.position, item: conversation, data: JSON.stringify(conversation) });
    });
  }
  deletedIds(user, kind) { return this.sql('SELECT id FROM deleted WHERE owner = ? AND kind = ?').all(safeKey(user), kind).map(row => row.id); }
  markDeleted(owner, kind, id) { this.sql('INSERT OR IGNORE INTO deleted (owner, kind, id) VALUES (?, ?, ?)').run(owner, kind, String(id)); }
  deleteConversation(user, kind, id) {
    this.transaction(() => {
      this.markDeleted(safeKey(user), kind, id);
      this.sql('DELETE FROM conversations WHERE user = ? AND kind = ? AND key = ?').run(user, kind, `i:${id}`);
    });
  }
  owners() { return this.sql('SELECT DISTINCT user, kind FROM conversations').all().map(row => ({ user: row.user, kind: row.kind })); }
  unfinishedConversations() {
    return this.sql("SELECT user, kind, data FROM conversations WHERE status IN ('running', 'waiting')").all()
      .map(row => ({ user: row.user, kind: row.kind, conversation: JSON.parse(row.data) }));
  }

  // One copy a day, used when the database is found damaged at startup.
  backup({ now = Date.now(), force = false } = {}) {
    const directory = path.dirname(this.file), target = path.join(directory, BACKUP), temporary = `${target}.tmp`;
    const previous = fs.statSync(target, { throwIfNoEntry: false });
    if (previous && !force && now - previous.mtimeMs < DAY) return false;
    fs.rmSync(temporary, { force: true });
    this.sql('VACUUM INTO ?').run(temporary);
    fs.renameSync(temporary, target);
    // The files imported from the former version are redundant after a while.
    const old = path.join(directory, JSON_BACKUP), done = fs.statSync(old, { throwIfNoEntry: false });
    if (done && now - done.mtimeMs > JSON_BACKUP_DAYS * DAY) fs.rmSync(old, { recursive: true, force: true });
    return true;
  }
  close() { this.statements.clear(); try { this.db.close(); } catch { /* already closed */ } }
}

function removeDatabase(file) { for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(file + suffix, { force: true }); }

// Copies the JSON files into a new database, then reads everything back and
// compares. The database takes its final name only when nothing differs, so an
// interruption at any moment leaves the original files in charge.
function importJson(directory, { report = noReport, beforeCommit = () => {} } = {}) {
  const source = new JsonStorage(directory, { report });
  const temporary = path.join(directory, `${DATABASE}.import`);
  removeDatabase(temporary);
  const target = new SqliteStorage(temporary, { create: true });
  const count = { users: 0, conversations: 0, unreadable: 0 };
  try {
    const users = source.readUsers(), lists = [];
    target.writeUsers(users); count.users = users.length;
    target.transaction(() => {
      for (const { user, kind } of source.owners()) {
        let list;
        try { list = source.readConversations(user, kind); }
        catch (error) {
          count.unreadable++;
          report('conversations_unreadable', `Un historique endommagé n’a pas pu être repris ; il est conservé dans ${JSON_BACKUP} : ${path.basename(source.sourceFile(user, kind))} (${error.message})`);
          continue;
        }
        target.writeRows(user, kind, list);
        lists.push({ user, kind, list }); count.conversations += list.length;
      }
      for (const name of fs.existsSync(source.chats) ? fs.readdirSync(source.chats) : []) {
        const match = DELETED_FILE.exec(name);
        if (match) for (const id of readJson(path.join(source.chats, name), [])) target.markDeleted(match[1], match[2], id);
      }
      target.sql('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('imported', JSON.stringify({ at: new Date().toISOString(), ...count }));
    });
    beforeCommit();
    target.users = null;
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (!same(target.readUsers(), users)) throw Error('Les comptes relus diffèrent des originaux.');
    for (const { user, kind, list } of lists) if (!same(target.readConversations(user, kind), list)) throw Error('Les conversations relues diffèrent des originales.');
    if (target.sql('SELECT COUNT(*) AS n FROM conversations').get().n !== count.conversations) throw Error('Le nombre de conversations diffère.');
    target.db.exec('PRAGMA journal_mode = DELETE'); // a single file, ready to be renamed
    target.close();
    fs.renameSync(temporary, path.join(directory, DATABASE));
  } catch (error) { target.close(); removeDatabase(temporary); throw error; }
  return count;
}

// Also finishes the job when the previous start was interrupted right after
// the import.
function setJsonAside(directory) {
  const chats = path.join(directory, 'chats'), backup = path.join(directory, JSON_BACKUP);
  const move = (from, to) => {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, fs.existsSync(to) ? `${to}.${stamp()}` : to);
  };
  if (fs.existsSync(path.join(directory, 'users.json'))) move(path.join(directory, 'users.json'), path.join(backup, 'users.json'));
  for (const name of fs.existsSync(chats) ? fs.readdirSync(chats) : []) if (name.endsWith('.json')) move(path.join(chats, name), path.join(backup, 'chats', name));
}

function openStorage(directory, { report = noReport, beforeCommit = undefined } = {}) {
  const file = path.join(directory, DATABASE), backup = path.join(directory, BACKUP);
  fs.mkdirSync(directory, { recursive: true });
  let storage = null, wasDamaged = false;
  const existed = fs.existsSync(file) && fs.existsSync(path.join(directory, JSON_BACKUP));
  if (fs.existsSync(file)) {
    try { storage = new SqliteStorage(file); }
    catch (error) {
      // 11 = damaged, 26 = not a database. Anything else (locked, access
      // refused) may pass: stopping is safer than starting without accounts.
      if (!error.damaged && ![11, 26].includes(error.errcode & 255)) throw Error(`La base des comptes et des conversations ne s’ouvre pas : ${error.message}`);
      const aside = `${file}.illisible-${stamp()}`;
      for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(file + suffix)) fs.renameSync(file + suffix, aside + suffix);
      wasDamaged = true;
      const restored = fs.statSync(backup, { throwIfNoEntry: false });
      if (restored) {
        fs.copyFileSync(backup, `${file}.import`); fs.renameSync(`${file}.import`, file);
        try { storage = new SqliteStorage(file); } catch { removeDatabase(file); }
      }
      report('database_damaged', storage
        ? `La base était endommagée : la copie du ${restored?.mtime.toLocaleString('fr-FR')} a été restaurée. Ancien fichier : ${aside}`
        : `La base était endommagée et aucune copie n’est lisible. Ancien fichier : ${aside}`);
    }
  }
  if (!storage) {
    // Without a readable copy, the files of the former version are all that is left.
    const former = path.join(directory, JSON_BACKUP);
    if (wasDamaged && fs.existsSync(former) && !fs.existsSync(path.join(directory, 'users.json'))) fs.cpSync(former, directory, { recursive: true });
    try { importJson(directory, { report, beforeCommit }); storage = new SqliteStorage(file); }
    catch (error) {
      if (fs.existsSync(file)) throw error;
      report('import_failed', `Le passage à la base SQLite a échoué ; les fichiers JSON restent utilisés : ${error.message}`);
      return new JsonStorage(directory, { report });
    }
  }
  // An older version was started since: its accounts are kept apart, not merged.
  if (existed && !wasDamaged && fs.existsSync(path.join(directory, 'users.json'))) report('json_reappeared', `Un fichier users.json plus récent que la base a été trouvé (ancienne version relancée ?). Il est conservé dans ${JSON_BACKUP}.`);
  try { setJsonAside(directory); }
  catch (error) { report('json_not_moved', `Les anciens fichiers n’ont pas pu être rangés ; nouvel essai au prochain démarrage : ${error.message}`); }
  return storage;
}

// Writes the former files again, to go back to a version without a database.
function exportJson(storage, directory) {
  const target = new JsonStorage(directory);
  if (fs.existsSync(target.usersFile)) throw Error(`Ce dossier contient déjà des comptes : ${directory}`);
  const users = storage.readUsers(); let conversations = 0;
  target.writeUsers(users);
  for (const { user, kind } of storage.owners()) {
    const list = storage.readConversations(user, kind);
    target.writeConversations(user, kind, list); conversations += list.length;
  }
  if (storage.kind === 'sqlite') {
    const deleted = new Map();
    for (const row of storage.sql('SELECT owner, kind, id FROM deleted').all()) {
      const name = `${row.owner}__${row.kind}.deleted.json`;
      deleted.set(name, [...(deleted.get(name) || []), row.id]);
    }
    for (const [name, ids] of deleted) writeJson(path.join(target.chats, name), ids);
  }
  return { users: users.length, conversations };
}

module.exports = { openStorage, exportJson, JsonStorage, SqliteStorage, DATABASE, BACKUP, JSON_BACKUP };
