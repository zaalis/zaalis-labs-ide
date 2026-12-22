'use strict';

// UserKnownHostsFile is a list separated by spaces, where % starts a token. A
// Windows account named "Jean Dupont" is enough to cut the path in two: ssh then
// writes the host key elsewhere, and never finds it again.
const knownHostsFile = (file, windows = process.platform === 'win32') => `UserKnownHostsFile="${(windows ? file.replace(/\\/g, '/') : file).replace(/%/g, '%%')}"`;

module.exports = { knownHostsFile };
