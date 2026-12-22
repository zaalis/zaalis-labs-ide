// @ts-check
'use strict';

// Reading a build log: hiding secrets, naming the step under way, finding the
// useful error line and, when the cause is known, what to do about it.

const { StringDecoder } = require('node:string_decoder');
const { sanitize } = require('../agent/secrets-mask');
const { secretContent } = require('../app/secret-scan');

const HIDDEN = '[secret masqué]';
// Colours and progress bars redrawn on one line.
const plain = (line) => line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b./g, '').replace(/^[\s\S]*\r(?=[^\r])/, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');

function maskLine(line, secrets = []) {
  let text = plain(line);
  for (const secret of secrets) if (secret && secret.length >= 6) text = text.split(secret).join(HIDDEN);
  text = sanitize(text);
  return secretContent(text) ? HIDDEN : text;
}

// Whole lines only: a secret cut between two packets would escape the filter.
class LogReader {
  constructor({ onText = (_text) => {}, secrets = [] } = {}) {
    this.onText = onText; this.secrets = secrets; this.decoder = new StringDecoder('utf8');
    this.rest = ''; this.inKey = false; this.lines = [];
  }
  push(chunk) {
    const parts = (this.rest + this.decoder.write(chunk)).split('\n');
    this.rest = parts.pop() || '';
    // A bar redrawn without any line break must not pile up in memory.
    if (this.rest.length > 65536) { parts.push(this.rest); this.rest = ''; }
    this.emit(parts);
  }
  end() { const last = this.rest + this.decoder.end(); this.rest = ''; if (last) this.emit([last]); }
  emit(parts) {
    const out = [];
    for (const part of parts) {
      if (/-----BEGIN [A-Z ]*PRIVATE KEY/.test(part)) this.inKey = true;
      const closes = /-----END [A-Z ]*PRIVATE KEY/.test(part);
      if (this.inKey) { if (closes) { this.inKey = false; out.push(HIDDEN); } continue; }
      out.push(maskLine(part, this.secrets));
    }
    if (!out.length) return;
    this.lines.push(...out);
    if (this.lines.length > 4000) this.lines.splice(0, this.lines.length - 3000);
    this.onText(out.join('\n') + '\n');
  }
}

// The cause, when it is one Zaalis can explain. Order matters: a full disk
// also makes the compiler fail.
/** @type {Array<[RegExp, string]>} */
const CAUSES = [
  [/No space left on device|ENOSPC|not enough (free )?(disk )?space/i, 'disk_full'],
  [/agreed to the Xcode license|xcodebuild -license|Xcode license agreements/i, 'xcode_license'],
  [/requires Xcode, but active developer directory|SDK "?iphoneos"? cannot be located|unable to find utility "xcodebuild"/i, 'xcode_missing'],
  [/errSecInternalComponent|User interaction is not allowed|errSecInteractionNotAllowed/i, 'keychain_locked'],
  [/requires a development team|No Account for Team|No profiles for|No signing certificate|no identity found/i, 'no_team'],
  [/iOS [\d.]+ is not installed|Unable to find a destination matching|iOS [\d.]+ Platform Not Installed/i, 'ios_sdk_missing'],
  [/invalid active developer path|no developer tools were found/i, 'tools_missing'],
  [/can't find crate for `(core|std)`|target may not be installed/i, 'rust_target_missing'],
  [/\b(cargo|rustc|rustup): (command )?not found/i, 'rust_missing'],
  [/\b(node|npm|npx): (command )?not found/i, 'node_missing'],
  [/\bflutter: (command )?not found/i, 'flutter_missing'],
  [/\bpod: (command )?not found/i, 'pods_missing'],
];
function cause(lines) {
  const tail = lines.slice(-400);
  for (const [pattern, code] of CAUSES) if (tail.some((line) => pattern.test(line))) return code;
  return '';
}

const STRONG = /^(\S+:\d+(:\d+)?: )?(fatal )?error(\[\w+\])?[: ]|: (fatal )?error(\[\w+\])?: |^npm (ERR!|error) (?!code|errno|A complete log|\s*$)|^\s*(\w*Error|Exception): |: command not found|: not found$|^ld: |^Undefined symbols|^clang: error|^FAILURE:|^✖|panicked at/i;
const WEAK = /\b(error|erreur|failed|échec|cannot|unable to)\b/i;
const NOISE = /\b0 (errors?|failed)\b|error: could not compile|error: build failed|^\*\* .* FAILED \*\*$|warnings? emitted|command .* failed with|The following build commands failed/i;
// The first real error explains the others; the last line rarely does.
function errorLine(lines) {
  const usable = lines.map((line) => line.trim()).filter((line) => line && !NOISE.test(line));
  return (usable.find((line) => STRONG.test(line)) || usable.filter((line) => WEAK.test(line)).pop() || usable[usable.length - 1] || '').slice(0, 500);
}
// What an AI needs to repair the build: around the first error, and the end.
function excerpt(lines, limit = 6000) {
  const at = lines.findIndex((line) => STRONG.test(line.trim()) && !NOISE.test(line)), tail = Math.max(0, lines.length - 40);
  const around = at < 0 ? [] : lines.slice(Math.max(0, at - 10), Math.min(tail, at + 30));
  const text = [...around, ...(around.length ? ['…'] : []), ...lines.slice(tail)].join('\n');
  return text.length > limit ? `${text.slice(0, limit / 2)}\n…\n${text.slice(-limit / 2)}` : text;
}

module.exports = { LogReader, maskLine, cause, errorLine, excerpt, HIDDEN };
