'use strict';

// The slash commands of the terminal, and how a typed line is read.

const SLASH = [
  { name: 'help', category: 'general', desc: 'liste toutes les commandes' },
  { name: 'clear', category: 'general', desc: 'effacer le contexte' },
  { name: 'compact', category: 'general', desc: 'compacter le contexte' },
  { name: 'reset', category: 'general', desc: 'reinitialisation locale' },
  { name: 'grep', category: 'tools', desc: 'chercher un motif', usage: '<motif> [chemin]', args: true },
  { name: 'search', category: 'tools', desc: 'recherche dans le navigateur intégré de zaalis IDE (--externe : navigateur du PC)', usage: '[--externe] <requete>', args: true },
  { name: 'deep-search', category: 'tools', desc: 'recherche web approfondie avec sources', usage: '<requete>', args: true },
  { name: 'glob', category: 'tools', desc: 'trouver des fichiers', usage: '<**/*.js>', args: true },
  { name: 'diff', category: 'tools', desc: 'afficher le diff Git', usage: '[staged|unstaged]' },
  { name: 'run', category: 'tools', desc: 'executer une commande', usage: '<commande>', args: true },
  { name: 'files', category: 'tools', desc: 'lister les fichiers du projet' },
  { name: 'review', category: 'review', desc: 'revue du diff Git local, ou d une pull request', usage: '[numéro de PR]', args: true },
  { name: 'security-review', category: 'review', desc: 'revue securite du diff' },
  { name: 'context', category: 'context', desc: 'afficher le contexte courant' },
  { name: 'status', category: 'context', desc: 'etat du CLI et du projet' },
  { name: 'doctor', category: 'context', desc: 'verifier l environnement' },
  { name: 'version', category: 'context', desc: 'version de zaalis' },
  { name: 'cost', category: 'context', desc: 'estimation tokens / cout' },
  { name: 'usage', category: 'context', desc: 'estimation tokens / cout' },
  { name: 'summary', category: 'context', desc: 'resumer la session' },
  { name: 'memory', category: 'context', desc: 'mémoire des corrections : list, on, off, delete' },
  { name: 'knowledge', category: 'context', desc: 'mémoire générale : list, add, delete', args: true },
  { name: 'plan', category: 'mode', desc: 'mode plan sans modification' },
  { name: 'permissions', category: 'mode', desc: 'changer le mode permissions', usage: '[plan|supervised|semi|auto]' },
  { name: 'model', category: 'mode', desc: 'changer de modele', usage: '[modele]', args: true },
  { name: 'connect', category: 'mode', desc: 'connecter un abonnement : chatgpt, xai, minimax' },
  { name: 'experiences', category: 'project', desc: 'memoire des corrections : list, on, off, delete' },
  { name: 'models', category: 'mode', desc: 'lister les modeles' },
  { name: 'effort', category: 'mode', desc: 'niveau de raisonnement' },
  { name: 'fast', category: 'mode', desc: 'reponses courtes' },
  { name: 'deep', category: 'mode', desc: 'reponses approfondies' },
  { name: 'init', category: 'project', desc: 'creer ZAALIS.md' },
  { name: 'remember', category: 'project', desc: 'ajouter une note a ZAALIS.md', usage: '<note>', args: true },
  { name: 'resume', category: 'project', desc: 'lister/rechercher les sessions et en reprendre une' },
  { name: 'export', category: 'project', desc: 'exporter la session' },
  { name: 'agents', category: 'project', desc: 'agents disponibles' },
  { name: 'cwd', category: 'project', desc: 'dossier courant' },
  { name: 'think', category: 'misc', desc: 'deplier la derniere reflexion' },
  { name: 'session', category: 'project', desc: 'lister les conversations partagées' },
  { name: 'sessions', category: 'project', desc: 'lister ou rechercher les conversations', args: true },
  { name: 'fork', category: 'project', desc: 'forker la conversation active', args: true },
  { name: 'rename', category: 'project', desc: 'renommer la conversation active', args: true },
  { name: 'archive', category: 'project', desc: 'archiver la conversation (off pour restaurer)' },
  { name: 'delete', category: 'project', desc: 'supprimer la conversation avec son identifiant', args: true },
  { name: 'tools', category: 'tools', desc: 'chercher un outil ou describe <nom>', args: true },
  { name: 'tasks', category: 'project', desc: 'list, create, run, cancel, pause, enable, delete', args: true },
  { name: 'exit', category: 'general', desc: 'quitter' },
  { name: 'quit', category: 'general', desc: 'quitter' },
];

function parseArgs(s) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s || '')) !== null) out.push(m[1] != null ? m[1] : (m[2] != null ? m[2] : m[3]));
  return out;
}

function parseInput(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  // `!commande` = raccourci shell direct (comme Claude Code).
  if (text.startsWith('!') && text.length > 1) {
    return { kind: 'command', name: 'run', arg: text.slice(1).trim(), raw: text };
  }
  // `# note` = ajoute la note à la mémoire projet ZAALIS.md (comme Claude Code).
  if (/^#\s+\S/.test(text)) {
    return { kind: 'command', name: 'remember', arg: text.replace(/^#\s+/, ''), raw: text };
  }
  if (text.startsWith('/')) {
    const [name, ...rest] = text.slice(1).split(/\s+/);
    return { kind: 'command', name, arg: rest.join(' '), raw: text };
  }
  return { kind: 'chat', text, raw: text };
}

module.exports = { SLASH, parseArgs, parseInput };
