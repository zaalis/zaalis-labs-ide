'use strict';

// What the model and the agents send back, turned into terminal text.

const { bold, brand, dim } = require('./terminal-text');

function cleanModelText(text) {
  return String(text || '')
    .replace(/<\|eos\|>/gi, '')
    .replace(/<\/s>/gi, '')
    .trim();
}

function isDangerousCommand(cmd) {
  const c = String(cmd || '');
  return [
    // Only what would wreck the PC or shared history: autonomous mode
    // runs everything else (rm -rf build, git reset, npm publish…).
    /\b(?:rm|rmdir|rd|del|erase|remove-item|ri)\b[^|;&]*?\s["']?(?:\/\*?|~[\\/]?|\$home|%userprofile%|\$env:userprofile|[a-z]:[\\/]?\*?|[a-z]:[\\/](?:windows|program files)[^\s"']*|[a-z]:[\\/]users(?:[\\/][^\\/\s"']+)?(?:[\\/](?:desktop|bureau|documents|downloads|pictures|images|music|videos|onedrive))?[\\/]?|\/(?:c|d|e)\/?|\/(?:etc|usr|bin|boot|home|users)(?:\/[^/\s]+)?\/?)["']?(?=\s|$)/i,
    /\bformat\s+[a-z]:/i, /\bmkfs\b/i, /\bdiskpart\b/i, /\b(?:clear-disk|format-volume|initialize-disk)\b/i,
    /\b(?:shutdown|reboot|poweroff|stop-computer|restart-computer)\b/i,
    /\bgit\s+push\b[\s\S]*(?:--force\b|\s-f\b|--force-with-lease|\s\+\S)/i
].some((re) => re.test(c));
}

// Short, human label for a streamed tool event ("read src/app.js", "grep …").
function agentToolLabel(event) {
  const tool = event.tool || 'outil';
  const input = event.input || {};
  const hint = input.path || input.file || input.pattern || input.command || input.cmd || input.query || '';
  return hint ? `${tool} ${String(hint).replace(/\n/g, ' ').slice(0, 60)}` : tool;
}

// Map a streamed agent event to terminal output: `status` updates the live
// spinner label (transient); `line` is appended permanently to the transcript.
function describeAgentEvent(event) {
  if (!event || !event.type) return {};
  switch (event.type) {
    case 'phase':
    case 'model_start':
      return { status: event.label || 'réflexion' };
    case 'tool_batch': {
      const n = Number(event.count || 0);
      return { status: `${n} ${n === 1 ? 'outil prévu' : 'outils prévus'}` };
    }
    case 'assistant_note': {
      const note = String(event.text || '').trim();
      return note ? { line: dim('  ▸ ' + note.replace(/\n/g, '\n    ')) } : {};
    }
    case 'tool_started':
      return { status: agentToolLabel(event) };
    case 'tool_done': {
      const name = agentToolLabel(event);
      const mark = event.error ? brand('✗') : (event.blocked ? dim('⊘') : brand('✓'));
      const summary = String(event.summary || name).replace(/\n/g, ' ');
      return { line: '  ' + mark + dim(' ' + summary), status: name };
    }
    default:
      return {};
  }
}

function printRows(title, rows) {
  console.log('\n' + bold(title));
  for (const [k, v] of rows) console.log(`  ${dim(String(k).padEnd(16))} ${v}`);
  console.log('');
}

function printBlock(title, text) {
  console.log('\n' + bold(title));
  console.log(String(text || '').trim() || dim('(vide)'));
  console.log('');
}

// Split an ANSI-colored string into physical rows of at most `width` visible
// columns, carrying the color escapes across each break. Keeps row accounting
// exact so the conversation never overflows into the input box.
function wrapAnsi(str, width) {
  const s = String(str);
  if (width < 1) return [s];
  const rows = [];
  let cur = '', w = 0;
  // Stack of currently-open SGR escapes. Each wrapped row re-opens them at its
  // start and closes with [0m at its end, so any row can become the top/bottom
  // of a scrolled window without leaking (or losing) color into its neighbours.
  let active = [];
  for (let i = 0; i < s.length; ) {
    if (s[i] === '\x1b') {
      const m = /^\x1b\[([0-9;]*)m/.exec(s.slice(i));
      if (m) {
        const esc = m[0], codes = m[1];
        cur += esc;
        if (codes === '' || codes === '0') active = [];                       // full reset
        else if (codes === '22') active = active.filter((a) => !/\[[12]m$/.test(a)); // bold/dim off
        else if (codes === '23') active = active.filter((a) => !/\[3m$/.test(a));    // italic off
        else if (codes === '24') active = active.filter((a) => !/\[4m$/.test(a));    // underline off
        else if (codes === '39') active = active.filter((a) => !/\[38;2;/.test(a));  // default fg
        else active.push(esc);
        i += esc.length;
        continue;
      }
    }
    if (w >= width) {
      if (active.length) cur += '\x1b[0m';   // close styles at the row break
      rows.push(cur);
      cur = active.join('');                 // re-open them on the next row
      w = 0;
    }
    cur += s[i]; w++; i++;
  }
  rows.push(cur);
  return rows;
}

module.exports = { cleanModelText, describeAgentEvent, isDangerousCommand, printBlock, printRows, wrapAnsi };
