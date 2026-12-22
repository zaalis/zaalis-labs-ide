'use strict';

// Full-screen parts of the CLI: menus with the arrow keys, welcome box, source cards.
const readline = require('node:readline');
const { ESC, bold, brand, clipText, dim, termCols, vlen } = require('./terminal-text');
const { VERSION } = require('./connection');
const { currentModelLabel } = require('./models');

// ---------------------------------------------------------------------------
// Raw-mode terminal primitives (arrow-key menus, redraw)
// ---------------------------------------------------------------------------
function renderedRows(text) {
  const cols = Math.max(1, termCols());
  return String(text).split('\n').reduce((total, line) => {
    return total + Math.max(1, Math.ceil(vlen(line) / cols));
  }, 0);
}
function rawOn() { readline.emitKeypressEvents(process.stdin); if (process.stdin.isTTY) process.stdin.setRawMode(true); process.stdin.resume(); }
function rawOff() { if (process.stdin.isTTY) process.stdin.setRawMode(false); }

// Generic arrow-navigable selector. `items` -> [{ label, hint }]. Optional
// onKey(key, index) lets the caller handle extra keys (e.g. Tab for effort);
// return true to request a re-render. Resolves with the chosen index, or -1.
function rawSelect({ title, items, footer, onKey, startIdx }) {
  return new Promise((resolve) => {
    let idx = Math.min(Math.max(startIdx || 0, 0), items.length - 1);
    let drawn = 0;
    const render = () => {
      const lines = [];
      if (title) lines.push(title);
      items.forEach((it, i) => {
        const sel = i === idx;
        const pointer = sel ? brand('❯ ') : '  ';
        const label = sel ? bold(it.label) : it.label;
        lines.push(pointer + label + (it.hint ? '  ' + dim(it.hint) : ''));
      });
      if (footer) lines.push('', dim(footer));
      // Count REAL rendered rows (a title/line may itself contain '\n'),
      // otherwise the cursor drifts down one row per redraw.
      const text = lines.join('\n');
      if (drawn) process.stdout.write(ESC + drawn + 'A' + '\r');
      process.stdout.write(ESC + '0J');
      process.stdout.write(text + '\n');
      drawn = renderedRows(text);
    };
    const done = (val) => {
      process.stdin.removeListener('keypress', onKp);
      resolve(val);
    };
    const onKp = (str, key) => {
      if (!key) return;
      if (key.name === 'up') { idx = (idx - 1 + items.length) % items.length; render(); }
      else if (key.name === 'down') { idx = (idx + 1) % items.length; render(); }
      else if (key.name === 'return' || key.name === 'enter') { done(idx); }
      else if (key.name === 'escape' || (key.ctrl && key.name === 'c')) { done(-1); }
      else if (onKey && onKey(key, idx)) { render(); }
    };
    process.stdin.on('keypress', onKp);
    render();
  });
}

// ---------------------------------------------------------------------------
// Welcome box (mirrors Claude Code's layout — no mascot)
// ---------------------------------------------------------------------------
const WORDMARK = [
  '                    ___     ',
  ' ____  ____ _____ _/ (_)____',
  '/_  / / __ `/ __ `/ / / ___/',
  ' / /_/ /_/ / /_/ / / (__  ) ',
  '/___/\\__,_/\\__,_/_/_/____/ ',
];

function box(lines, label) {
  const width = Math.min((process.stdout.columns || 90), 92);
  const inner = width - 2;
  const top = brand('╭─') + brand(' ' + label + ' ') + brand('─'.repeat(Math.max(0, inner - vlen(label) - 3))) + brand('╮');
  const bottom = brand('╰' + '─'.repeat(inner) + '╯');
  const rows = lines.map((l) => {
    const pad = Math.max(0, inner - 1 - vlen(l));
    return brand('│') + ' ' + l + ' '.repeat(pad) + brand('│');
  });
  return [top, ...rows, bottom].join('\n');
}

// A single bordered "card" for one deep-search source — the terminal
// equivalent of the tool-card rectangles the IDE renders in the chat panel.
function sourceCard(i, r) {
  const width = Math.min((process.stdout.columns || 90), 92);
  const usable = width - 3; // matches box()'s '│ ' + content + '│' layout
  const lines = [bold(clipText(r.title || r.url || 'Source', usable))];
  if (r.url) lines.push(dim(clipText(r.url, usable)));
  const snippet = r.snippet || r.description || r.error || '';
  if (snippet) lines.push(clipText(snippet, usable));
  return box(lines, dim(`source ${i}`));
}

function welcome(me, cwd) {
  const left = [];
  WORDMARK.forEach((w) => left.push(brand(w)));
  left.push('');
  left.push(bold(`Bienvenue ${me ? me.profile.pseudo : ''} !`));
  left.push(dim('Modèle : ') + currentModelLabel());
  if (me) left.push(dim(me.email));
  left.push(dim(cwd));

  const right = [
    bold(brand('Pour démarrer')),
    'Tapez votre message puis Entrée.',
    dim('/model') + '  changer de modèle',
    dim('/models') + ' lister les modèles',
    dim('/help') + '   toutes les commandes',
    dim('/exit') + '   quitter',
  ];

  // Two columns side by side.
  const LW = 30;
  const rows = [];
  const n = Math.max(left.length, right.length);
  for (let i = 0; i < n; i++) {
    const l = left[i] || '';
    const r = right[i] || '';
    const lpad = Math.max(0, LW - vlen(l));
    rows.push(l + ' '.repeat(lpad) + '  ' + r);
  }
  return box(rows, brand(`zaalis v${VERSION}`));
}

module.exports = { rawOff, rawOn, rawSelect, sourceCard, welcome };
