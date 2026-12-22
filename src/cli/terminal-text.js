'use strict';

// Colours, widths and Markdown for the terminal.


// Reads the terminal at each call: it may be resized at any time.
const ESC = '\x1b[';
const termCols = () => process.stdout.columns || 90;
const termRows = () => process.stdout.rows || 24;
const out = (s) => process.stdout.write(s);

// ---------------------------------------------------------------------------
// Colors (truecolor ANSI, with a NO_COLOR / non-TTY fallback)
// ---------------------------------------------------------------------------
const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const RGB = (r, g, b) => (s) => (COLOR ? `\x1b[38;2;${r};${g};${b}m${s}\x1b[0m` : String(s));
const brand = RGB(99, 102, 241);   // zaalis purple — matches IDE --accent #6366f1
const dim = (s) => (COLOR ? `\x1b[2m${s}\x1b[0m` : String(s));
const bold = (s) => (COLOR ? `\x1b[1m${s}\x1b[0m` : String(s));
const green = RGB(126, 200, 120);
const yellow = RGB(220, 180, 90);
const gray = RGB(150, 150, 150);

// Visible length, ignoring ANSI escapes — needed to pad inside the box.
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');
const vlen = (s) => stripAnsi(s).length;
function clipText(s, width) {
  const text = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  if (width <= 0) return '';
  if (text.length <= width) return text;
  if (width <= 3) return '.'.repeat(width);
  return text.slice(0, width - 3).trimEnd() + '...';
}

// ---------------------------------------------------------------------------
// Minimal Markdown -> ANSI renderer (no external dependency — pure Node)
// Turns the **bold**, ### headings, `code`, lists, links… that the models emit
// into styled terminal text, so the raw markup symbols stop showing. Uses
// attribute-specific resets (22/23/24/39) so nested styles don't kill each
// other, and which `vlen` still strips correctly.
// ---------------------------------------------------------------------------
const mdBold  = (s) => (COLOR ? `\x1b[1m${s}\x1b[22m` : String(s));
const mdItal  = (s) => (COLOR ? `\x1b[3m${s}\x1b[23m` : String(s));
const mdUnder = (s) => (COLOR ? `\x1b[4m${s}\x1b[24m` : String(s));
const mdCode  = (s) => (COLOR ? `\x1b[38;2;220;180;90m${s}\x1b[39m` : String(s));

function mdInline(s) {
  s = String(s);
  s = s.replace(/`([^`]+)`/g, (_, c) => mdCode(c));                     // `code`
  s = s.replace(/\*\*([^*]+)\*\*/g, (_, c) => mdBold(c));               // **bold**
  s = s.replace(/__([^_]+)__/g, (_, c) => mdBold(c));                   // __bold__
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, (_, p, c) => p + mdItal(c)); // *italic*
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => mdUnder(t) + dim(' (' + u + ')')); // [t](url)
  return s;
}

function mdRender(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const res = [];
  let inFence = false;
  let fenceInfo = '';
  let fenceLines = [];
  const codePreviewWidth = () => Math.max(30, Math.min(140, (termCols() || 80) - 6));
  const codeLine = (raw) => {
    const s = String(raw == null ? '' : raw);
    const w = codePreviewWidth();
    return s.length > w ? s.slice(0, Math.max(1, w - 3)).trimEnd() + '...' : s;
  };
  const flushFence = () => {
    while (fenceLines.length && fenceLines[fenceLines.length - 1] === '') fenceLines.pop();
    const body = fenceLines.join('\n');
    const info = fenceInfo.trim() || 'code';
    const shouldFold = fenceLines.length > 14 || body.length > 1200;
    if (!shouldFold) {
      for (const line of fenceLines) res.push(mdCode('  ' + line));
    } else {
      const preview = fenceLines.slice(0, Math.min(3, fenceLines.length));
      res.push(dim(`  [${info} replie: ${fenceLines.length} lignes, ${body.length} caracteres]`));
      for (const line of preview) res.push(mdCode('  ' + codeLine(line)));
      if (fenceLines.length > preview.length) res.push(dim(`  ... ${fenceLines.length - preview.length} lignes masquees`));
    }
    fenceInfo = '';
    fenceLines = [];
  };
  for (const raw of lines) {
    const fence = raw.match(/^\s*```(.*)$/);
    if (fence) {
      if (inFence) {
        flushFence();
        inFence = false;
      } else {
        inFence = true;
        fenceInfo = fence[1] || '';
        fenceLines = [];
      }
      continue;
    }
    if (inFence) { fenceLines.push(raw); continue; }                    // code block body
    const line = raw;
    const h = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*$/);             // # heading
    if (h) { const t = mdInline(h[2]); res.push(h[1].length <= 2 ? mdBold(brand(t)) : mdBold(t)); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { res.push(dim('─'.repeat(Math.min(48, Math.max(3, (termCols() || 80) - 2))))); continue; } // ---
    const bq = line.match(/^\s*>\s?(.*)$/);                             // > quote
    if (bq) { res.push(dim('▎ ') + mdInline(bq[1])); continue; }
    const bullet = line.match(/^(\s*)[-*+]\s+(.*)$/);                   // - bullet
    if (bullet) { res.push(bullet[1] + brand('•') + ' ' + mdInline(bullet[2])); continue; }
    const num = line.match(/^(\s*)(\d{1,3})\.\s+(.*)$/);               // 1. numbered
    if (num) { res.push(num[1] + brand(num[2] + '.') + ' ' + mdInline(num[3])); continue; }
    res.push(mdInline(line));
  }
  if (inFence) flushFence();
  return res.join('\n');
}

module.exports = { ESC, bold, brand, clipText, dim, gray, green, mdRender, out, termCols, termRows, vlen, yellow };
