'use strict';

// Recognises, in the tools a turn used, an error that cost real effort and was
// then solved: the same check failing several times (over one or more turns)
// before it passes. No model call: only what the tools reported is used.

const { tokenize, fold } = require('../services/text-search');

const EDITS = new Set(['write', 'edit', 'apply_patch', 'multi_edit']);
const CHECK = /\b(test|tests|check|lint|build|make|cmake|ninja|cargo|gradle|mvn|dotnet|pytest|unittest|verify|tsc|node|python|py|npm|pnpm|yarn|bun|deno|go|gcc|clang|cl|msbuild|java|ruby|php|swift|xcodebuild|docker|run)\b/i;
// Commands whose failure says "nothing found", not "something is broken".
const LOOKUP = /^\s*(?:rg|grep|findstr|find|ls|dir|cat|type|which|where|test|git\s+(?:diff|status|log|grep|show)|Get-ChildItem|Select-String|Test-Path)\b/i;
const ERROR_LINE = /(?:\berror\b|\berreur\b|exception|\bfailed\b|\bfailure\b|échec|panicked|\bfatal\b|cannot |can't |unable to|undefined|not found|introuvable|unresolved|segmentation|denied|refus|traceback|E[A-Z]{4,}\b)/i;
const COUNTERS = /^\W*(?:ℹ|#|\d+\s+)?\s*(?:tests?|pass(?:ed)?|fail(?:ed|ures?)?|errors?|warnings?|skipped|total|suites?)\W*\d*\W*$/i;

function parse(text) { try { return JSON.parse(text) || {}; } catch { return {}; } }
function exitCode(value) { return value.exit_code ?? value.exitCode ?? value.output?.exit_code ?? null; }
function outputOf(tool) {
  const value = parse(tool.text);
  const parts = [value.stderr, value.stdout, value.output, value.message, value.error].filter(part => typeof part === 'string' && part.trim());
  return parts.length ? parts.join('\n') : typeof tool.text === 'string' ? tool.text : '';
}
const external = tool => /__/.test(tool.tool || '');

// The line that names the error: the last one of a Python traceback, else the
// first telling line. Counters such as "fail 3" say nothing.
function errorExcerpt(text, max = 600) {
  const lines = String(text || '').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const telling = lines.filter(line => line.length > 6 && ERROR_LINE.test(line) && !COUNTERS.test(line) && !/^at\s/.test(line));
  if (!telling.length) return lines.slice(-3).join('\n').slice(0, max);
  if (/^Traceback/m.test(lines.join('\n'))) {
    const last = [...lines].reverse().find(line => /^[\w.]*(?:Error|Exception|Interrupt|Exit)\b/.test(line));
    if (last) return last.slice(0, max);
  }
  return [...new Set(telling)].slice(0, 3).join('\n').slice(0, max);
}

// Two occurrences of one error differ by paths, line numbers and addresses only.
function signature(text) {
  return fold(errorExcerpt(text))
    .replace(/(?:[a-z]:)?[\\/][^\s:'"()]+/g, ' ')
    .replace(/0x[0-9a-f]+|\b[0-9a-f]{8,}\b|\d+/g, ' ')
    .replace(/[^\p{L}_]+/gu, ' ').trim().slice(0, 300);
}
function sameError(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const left = new Set(tokenize(a)), right = new Set(tokenize(b));
  if (left.size < 3 || right.size < 3) return false;
  let common = 0;
  for (const word of left) if (right.has(word)) common += 1;
  return common / (left.size + right.size - common) >= 0.7;
}

const commandKey = command => fold(command).replace(/\s*(?:2>&1|\|\s*(?:tail|head|select-object).*|>\s*\S+)\s*/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);

// Only what the next turns need to go on counting.
function compact(tool) {
  const kind = EDITS.has(tool.tool) ? 'edit' : 'check';
  const base = { kind, at: tool.at || Date.now(), agent: tool.agentId || 'lead' };
  if (kind === 'edit') return tool.error || tool.blocked ? null : { ...base, file: String(tool.input?.path || tool.input?.file_path || '') };
  if (tool.blocked || !(tool.tool === 'run' || external(tool))) return null;
  const command = tool.tool === 'run' ? String(tool.input?.command || '') : tool.tool;
  if (!command || (tool.tool === 'run' && (LOOKUP.test(command) || !CHECK.test(command)))) return null;
  const value = parse(tool.text), code = exitCode(value);
  const failed = !!tool.error || value.timed_out === true || (code !== null && code !== 0);
  if (!failed && tool.tool === 'run' && code === null) return null; // still running: unknown
  const output = failed ? outputOf(tool) : '';
  return { ...base, command: command.slice(0, 500), key: commandKey(command), failed, code, ...(failed ? { error: errorExcerpt(output), signature: signature(output) } : {}) };
}

// -> null, or the solved error with the effort it took.
function solvedError(steps) {
  let best = null;
  for (const key of new Set(steps.filter(step => step.failed).map(step => step.key))) {
    const runs = steps.map((step, index) => ({ step, index })).filter(({ step }) => step.key === key);
    const last = runs[runs.length - 1];
    if (last.step.failed) continue;
    const failures = runs.filter(({ step }) => step.failed);
    const edits = steps.filter((step, index) => step.kind === 'edit' && index > failures[0].index && index < last.index);
    if (!edits.length) continue; // it passed on its own: nothing was learnt
    const minutes = Math.max(0, (last.step.at - failures[0].step.at) / 60000);
    const costly = failures.length >= 3 || (failures.length >= 2 && edits.length >= 2) || minutes >= 10;
    if (!costly) continue;
    const found = {
      error: failures[0].step.error, signature: failures[0].step.signature,
      lastError: failures[failures.length - 1].step.error, command: last.step.command,
      attempts: failures.length, edits: edits.length, minutes: Math.round(minutes),
      files: [...new Set(edits.map(step => step.file).filter(Boolean))],
    };
    if (!best || found.attempts + found.minutes / 5 > best.attempts + best.minutes / 5) best = found;
  }
  return best;
}
const unresolved = steps => {
  const last = new Map();
  for (const step of steps) if (step.kind === 'check') last.set(step.key, step);
  return [...last.values()].some(step => step.failed);
};

// The cause and the remedy, taken from the answer the AI gave to the user.
function explain(response) {
  const text = String(response || '').replace(/```[\s\S]*?```/g, ' ').trim();
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map(part => part.replace(/^[\s>*#-]+|\*\*/g, '').trim()).filter(part => part.length > 15);
  const cause = sentences.filter(part => /\b(?:cause|causes|caused|parce que|car|venait|provenait|vient|du a|due a|dues a|because|due to|root cause|en realite|le probleme etait|the problem was|the issue was)\b/i.test(fold(part))).slice(0, 3).join(' ');
  const report = /(?:^|\n)\W*mini[ -]?(?:rapport|report)\W*\n?([\s\S]+)$/i.exec(text);
  const solution = (report ? report[1] : text).trim();
  return { cause: cause.slice(0, 900), solution: solution.slice(0, 1800) };
}

module.exports = { compact, solvedError, unresolved, errorExcerpt, signature, sameError, explain };
