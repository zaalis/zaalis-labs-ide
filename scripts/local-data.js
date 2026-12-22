'use strict';
// Reads the accounts and vault key of a data folder, whatever version wrote it.
const fs = require('node:fs'), path = require('node:path');
const { JsonStorage, SqliteStorage, DATABASE } = require('../src/services/storage');
const { loadInstallSecret, PREFIX } = require('../src/services/install-secret');

function withStorage(directory, work) {
  const file = path.join(directory, DATABASE);
  const storage = fs.existsSync(file) ? new SqliteStorage(file) : new JsonStorage(directory);
  try { return work(storage); } finally { storage.close(); }
}
const readUsers = directory => withStorage(directory, storage => storage.readUsers());
const writeUsers = (directory, users) => withStorage(directory, storage => storage.writeUsers(users));
function readSecret(directory) {
  const file = path.join(directory, 'secret'), text = fs.readFileSync(file, 'utf8');
  return text.startsWith(PREFIX) ? loadInstallSecret(file) : text;
}
module.exports = { readUsers, writeUsers, readSecret };
