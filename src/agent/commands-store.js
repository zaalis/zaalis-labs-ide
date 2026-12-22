'use strict';

// Custom slash commands, the Claude Code way: one Markdown file per command.
//
//   <projet>/.zaalis/commands/<nom>.md      commands of this project
//   <projet>/.claude/commands/<nom>.md      the same files Claude Code reads
//   <données>/commands/<nom>.md             personal commands, every project
//
// A file may start with a front matter (description, argument-hint, model).
// Its body is the prompt: $ARGUMENTS is replaced by everything typed after the
// command, $1…$9 by the individual arguments. A sub-folder becomes a prefix:
// .zaalis/commands/git/fix.md is /git:fix.

const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 64 * 1024;
const MAX_COMMANDS = 200;
const NAME = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;

function frontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const meta = {};
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const at = line.indexOf(':');
      if (at > 0) meta[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return { meta, body: (match ? text.slice(match[0].length) : text).replace(/\r\n?/g, '\n').trim() };
}

function splitArgs(text) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function isPlainDirectory(dir) {
  try { const stat = fs.lstatSync(dir); return stat.isDirectory() && !stat.isSymbolicLink(); } catch { return false; }
}

function readRoot(root, scope, found) {
  if (!isPlainDirectory(root)) return;
  const walk = (dir, prefix, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (found.size >= MAX_COMMANDS || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 2) { walk(full, `${prefix}${entry.name.toLowerCase()}:`, depth + 1); continue; }
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
      const name = (prefix + entry.name.replace(/\.md$/i, '')).toLowerCase();
      if (!NAME.test(name)) continue;
      let text;
      try { if (fs.statSync(full).size > MAX_BYTES) continue; text = fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, ''); } catch { continue; }
      const { meta, body } = frontMatter(text);
      if (!body) continue;
      const firstLine = body.split('\n').find((line) => line.trim()) || '';
      found.set(name, {
        name, scope, file: full,
        description: (meta.description || firstLine.replace(/^#+\s*/, '')).slice(0, 200),
        argumentHint: (meta['argument-hint'] || '').slice(0, 120),
        body,
      });
    }
  };
  walk(root, '', 0);
}

class CommandsStore {
  constructor(dataDir) { this.dataDir = dataDir; }
  personalDir(userDir) { return path.join(userDir, 'commands'); }
  // Later roots win: a project command overrides a personal one of the same name.
  list(userDir, project) {
    const found = new Map();
    readRoot(this.personalDir(userDir), 'user', found);
    if (project) {
      readRoot(path.join(project, '.claude', 'commands'), 'project', found);
      readRoot(path.join(project, '.zaalis', 'commands'), 'project', found);
    }
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
  get(userDir, project, name) {
    return this.list(userDir, project).find((command) => command.name === String(name || '').toLowerCase()) || null;
  }
  // The prompt the model receives for `/name args`.
  expand(command, args) {
    const text = String(args || '').trim();
    const parts = splitArgs(text);
    let prompt = command.body.replace(/\$ARGUMENTS\b/g, text).replace(/\$([1-9])\b/g, (_, n) => parts[Number(n) - 1] || '');
    // A command that never mentions its arguments still receives them.
    if (text && !/\$ARGUMENTS\b|\$[1-9]\b/.test(command.body)) prompt += `\n\n${text}`;
    return `COMMANDE /${command.name}\n\n${prompt}`;
  }
  // Create a new command file from a template; never overwrites.
  create(userDir, project, name, { scope = 'project', description = '', body = '' } = {}) {
    const clean = String(name || '').trim().toLowerCase().replace(/^\//, '');
    if (!NAME.test(clean) || clean.includes(':')) throw Object.assign(new Error('Nom de commande invalide (lettres, chiffres, - _ .).'), { status: 400 });
    if (scope === 'project' && !project) throw Object.assign(new Error('Ouvrez un projet pour créer une commande de projet.'), { status: 400 });
    const dir = scope === 'project' ? path.join(project, '.zaalis', 'commands') : this.personalDir(userDir);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${clean}.md`);
    const content = `---\ndescription: ${(description || `Commande ${clean}`).replace(/[\r\n]+/g, ' ')}\nargument-hint: [arguments]\n---\n${body || 'Décris ici ce que l’IA doit faire. $ARGUMENTS est remplacé par ce que tu tapes après la commande.\n\n$ARGUMENTS'}\n`;
    fs.writeFileSync(file, content, { flag: 'wx' });
    return { name: clean, file };
  }
}

module.exports = { CommandsStore, frontMatter, splitArgs };
