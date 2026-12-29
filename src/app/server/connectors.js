// @ts-check
'use strict';

// State of the Blender, Houdini and Maya links.

const path = require('path');
const crypto = require('crypto');
const mcpRegistry = require('../../agent/mcp-registry');
const blenderConnector = require('../../integrations/blender-connector');
const dccConnector = require('../../integrations/dcc/connector');

const { APP_DIR, DATA_DIR } = require('./environment');
const { loadUsers, saveUsers } = require('./accounts');

// ---------------------------------------------------------------------------
// BLENDER, HOUDINI, MAYA — driven through the Zaalis bridge (protected)
// ---------------------------------------------------------------------------
// <app> is blender, houdini or maya:
// GET    /api/<app>/status    found? bridge installed? open right now?
// POST   /api/<app>/install   install the shipped bridge (explicit consent)
// POST   /api/<app>/connect   give the agent access
// DELETE /api/<app>/connect   take it away
// POST   /api/<app>/readonly  { readOnly } look only, change nothing
// POST   /api/<app>/open      start the application
blenderConnector.rememberVersionsIn(path.join(DATA_DIR, 'blender-versions.json'));
const blender = blenderConnector.create({ addonDirs: [path.join(APP_DIR, 'blender'), path.join(APP_DIR, 'native', 'blender')] });
const dccSourceDirs = [APP_DIR, path.join(APP_DIR, 'native')];
const dccServers = { blender, houdini: dccConnector.create('houdini', { sourceDirs: dccSourceDirs }), maya: dccConnector.create('maya', { sourceDirs: dccSourceDirs }) };
const DCC_LABELS = { blender: 'Blender', houdini: 'Houdini', maya: 'Maya' };
const newDccToken = () => crypto.randomBytes(32).toString('base64url');
const DCC_TOKENS = Object.fromEntries(Object.keys(dccServers).map((id) => [id, { full: newDccToken(), readOnly: newDccToken() }]));
// Off until the user turns it on. An account that had the former "Blender MCP"
// preset enabled keeps Blender connected without doing anything.
function dccLinked(user, id) {
  if (user && user[id]) return user[id].connected === true;
  return id === 'blender' && ((user && user.mcpServers) || []).some((server) => mcpRegistry.isBlenderPreset(server) && server.enabled !== false);
}
const dccReadOnly = (user, id) => !!(user && user[id] && user[id].readOnly);
function setDccSettings(userId, id, changes) {
  const users = loadUsers();
  const user = users.find((entry) => entry.id === userId);
  if (!user) throw Object.assign(new Error('Utilisateur introuvable.'), { status: 404 });
  user[id] = { connected: dccLinked(user, id), readOnly: dccReadOnly(user, id), ...changes };
  saveUsers(users);
  return user;
}

module.exports = {
  DCC_LABELS, DCC_TOKENS, dccLinked, dccReadOnly, dccServers, setDccSettings,
};
