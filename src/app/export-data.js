// @ts-check
'use strict';

// zaalis-server.exe --export-json <folder>
// Writes the accounts and conversations as the JSON files used before the
// database, to go back to an older version or to read them elsewhere.

const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR, SECRET_FILE } = require('./server/environment');
const { loadInstallSecret } = require('../services/install-secret');
const { exportJson, SqliteStorage, DATABASE } = require('../services/storage');

function run(argv) {
  const folder = argv[argv.indexOf('--export-json') + 1];
  if (!folder) { console.error('Usage : --export-json <dossier>'); return 1; }
  const target = path.resolve(folder);
  try {
    if (target === path.resolve(DATA_DIR)) throw Error('Choisissez un autre dossier que celui des données.');
    const storage = new SqliteStorage(path.join(DATA_DIR, DATABASE));
    const count = exportJson(storage, target);
    storage.close();
    // Older versions only read the key of the vault in clear.
    fs.writeFileSync(path.join(target, 'secret'), loadInstallSecret(SECRET_FILE, { report: (_code, message) => console.error(message) }), { mode: 0o600 });
    console.log(`${count.users} compte(s) et ${count.conversations} conversation(s) exportés dans ${target}`);
    console.log('Attention : le fichier « secret » de ce dossier ouvre vos clés API. Ne le partagez pas.');
    return 0;
  } catch (error) { console.error(`Export impossible : ${error.message}`); return 1; }
}

module.exports = { run };
