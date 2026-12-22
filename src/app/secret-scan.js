// @ts-check
'use strict';

// Last check before a commit: a credential that reaches a pushed commit has to
// be revoked, deleting the file afterwards is not enough.

const FILE_NAMES = /(^|\/)(\.env(\.(?!example$|sample$|template$)[\w.-]+)?|id_rsa|id_dsa|id_ecdsa|id_ed25519|credentials\.json|\.npmrc|\.pypirc)$|\.(pem|p12|pfx|keystore)$/i;

/** @type {[string, RegExp][]} */
const PATTERNS = [
  ['clé privée', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP |ENCRYPTED )?PRIVATE KEY/],
  ['clé Anthropic', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['clé OpenAI', /\bsk-(?:proj-|svcacct-)[A-Za-z0-9_-]{20,}/],
  ['jeton GitHub', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/],
  ['clé d’accès AWS', /\bAKIA[0-9A-Z]{16}\b/],
  ['clé Google', /\bAIza[0-9A-Za-z_-]{35}/],
  ['jeton Slack', /\bxox[abprs]-[A-Za-z0-9-]{20,}/],
];

// `names`: staged paths; `patch`: the staged diff. Only added lines count, so
// removing a leaked key is never blocked.
function scanStaged(names, patch) {
  const found = names.filter((name) => FILE_NAMES.test(name)).map((name) => ({ file: name, reason: 'fichier de secrets' }));
  let file = '';
  for (const line of String(patch).split('\n')) {
    if (line.startsWith('+++ ')) { file = line.slice(4).replace(/^b\//, '').trim(); continue; }
    if (!line.startsWith('+')) continue;
    for (const [reason, pattern] of PATTERNS) {
      if (pattern.test(line) && !found.some((item) => item.file === file && item.reason === reason)) found.push({ file, reason });
    }
  }
  return found;
}

// The same rules for a file on its own: what the Mac build may not send.
const secretName = (name) => FILE_NAMES.test(name);
// A source file may name the header of a key (this one does): there, a key is
// a header followed by its body.
const KEY_BODY = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:\\?[rn"'`+,\s]|\\n)*(?:[A-Za-z-]+: [^\n]*\n\s*)*[A-Za-z0-9+/]{40}/;
// Tests and documentation show invented ones: "AKIA…EXAMPLE", "ghp_AAAAAAAA…".
const invented = (value) => /(.)\1{7}|EXAMPLE/.test(value);
function secretContent(text) {
  for (const [reason, pattern] of PATTERNS) {
    if (reason === 'clé privée') { if (KEY_BODY.test(text)) return reason; continue; }
    if (!pattern.test(text)) continue;
    for (const [value] of text.matchAll(new RegExp(pattern.source, 'g'))) if (!invented(value)) return reason;
  }
  return '';
}

module.exports = { scanStaged, secretName, secretContent };
