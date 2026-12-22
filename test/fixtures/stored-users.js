'use strict';

const path = require('node:path');
const { SqliteStorage, DATABASE } = require('../../src/services/storage');

// What a running server has written about its accounts, as text.
function storedUsers(directory) {
  const storage = new SqliteStorage(path.join(directory, DATABASE));
  try { return JSON.stringify(storage.readUsers()); } finally { storage.close(); }
}

module.exports = { storedUsers };
