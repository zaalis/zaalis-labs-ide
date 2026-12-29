'use strict';

// What the model reads of a window: one short line per control instead of raw
// JSON, and after a gesture only the lines that changed. Every line is paid for
// again at each later step of the task, so nothing is said twice.

const MAX_CHARS = 16_000;
// Boxes and window furniture: nothing to click or read there.
const FURNITURE = new Set(['group', 'scrollbar', 'thumb', 'titlebar', 'separator', 'pane', 'custom']);
const FURNITURE_ID = /^(Minimize|Maximize|TitleBar|LightDismiss|(Vertical|Horizontal)(ScrollBar|(Small|Large)(Increase|Decrease)|Thumb))$/;
// Where the size matters as much as the middle (drawing, selecting, scrolling).
const SIZED = new Set(['edit', 'document', 'slider', 'list', 'table', 'tree', 'image', 'datagrid']);
// Windows' own invisible helpers, listed as open windows.
const HELPERS = /^(TextInputHost|TabTip|NVIDIA Overlay|SystemSettingsBroker|cua-driver)$/i;

const clean = (value, cap) => {
  const line = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return line.length > cap ? `${line.slice(0, cap)}…` : line;
};
const plain = (value) => String(value == null ? '' : value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const labelOf = (element) => element.label || element.title || element.help || '';

function middle(item) {
  if (Array.isArray(item.center)) return item.center.map(Math.round);
  const f = item.frame;
  return Array.isArray(f) && f.length === 4 ? [Math.round(f[0] + f[2] / 2), Math.round(f[1] + f[3] / 2)] : null;
}

function elementLine(element) {
  const role = String(element.role || '').replace(/^AX/, ''), at = middle(element);
  let line = `${clean(labelOf(element), 160) || '(sans nom)'} (${role})`;
  if (at) line += ` @${at.join(',')}`;
  if (SIZED.has(role.toLowerCase()) && Array.isArray(element.frame)) line += ` ${Math.round(element.frame[2])}x${Math.round(element.frame[3])}`;
  if (element.id) line += ` #${clean(element.id, 80)}`;
  if (element.enabled === false) line += ' [inactif]';
  if (element.focused) line += ' [focus]';
  if (element.password || element.secure) line += ' [mot de passe]';
  // Line breaks are kept: a document's value is its text.
  if (element.value != null && element.value !== '') line += ` = « ${String(element.value).replace(/\r\n?/g, '\n').slice(0, 500)} »`;
  return line;
}

function elementLines(elements) {
  const inside = (outer, at) => Array.isArray(outer.frame) && at && at[0] >= outer.frame[0] && at[1] >= outer.frame[1] && at[0] <= outer.frame[0] + outer.frame[2] && at[1] <= outer.frame[1] + outer.frame[3];
  const isText = (element) => /text/i.test(element.role || '') && !/field|area/i.test(element.role || '');
  const holders = elements.filter((element) => !isText(element) && !FURNITURE.has(String(element.role || '').toLowerCase()) && !/window/i.test(element.role || '') && labelOf(element));
  return elements.filter((element) => {
    if (FURNITURE_ID.test(element.id || '')) return false;
    if (FURNITURE.has(String(element.role || '').toLowerCase()) && !element.focused && element.value == null) return false;
    // The caption drawn on a button or a tab repeats that control's own name.
    if (isText(element) && element.value == null) {
      const caption = plain(labelOf(element)), at = middle(element);
      if (!caption || holders.some((holder) => plain(labelOf(holder)).includes(caption) && inside(holder, at))) return false;
    }
    return true;
  }).map(elementLine);
}

// Text read in the picture that the controls do not already give.
function ocrLines(ocr, elements) {
  const known = plain(elements.map((element) => `${labelOf(element)} ${element.value || ''}`).join(' '));
  const rich = elements.length >= 8;
  return ocr.filter((line) => {
    const words = plain(line.text);
    // Next to real controls, one or two stray characters are misread icons.
    return words && !(rich && words.length < 3) && !known.includes(words);
  }).map((line) => { const at = middle(line); return `${clean(line.text, 400)}${at ? ` @${at.join(',')}` : ''}`; });
}

function windowsLine(list) {
  return (Array.isArray(list) ? list : []).filter((w) => w && w.title && !HELPERS.test(w.app || '')).slice(0, 25)
    .map((w) => `${clean(w.title, 80)}${w.app ? ` (${clean(w.app, 60)})` : ''}`).join(' ; ');
}

function fit(lines, room) {
  let used = 0, count = 0;
  while (count < lines.length && used + lines[count].length + 1 <= room) used += lines[count++].length + 1;
  return { lines: lines.slice(0, count), left: lines.length - count };
}

// The same text a few pixels away is the same line: OCR never measures it
// twice alike.
function settle(before, after) {
  const split = (line) => /^([^]*) @(-?\d+),(-?\d+)$/.exec(line);
  const old = (before || []).map(split).filter(Boolean);
  return after.map((line) => {
    const now = split(line);
    const same = now && old.find((was) => was[1] === now[1] && Math.abs(was[2] - now[2]) <= 6 && Math.abs(was[3] - now[3]) <= 6);
    return same ? same[0] : line;
  });
}

// Lines that appeared and disappeared, or null when so much differs that the
// whole window reads better.
function changes(before, after) {
  if (!before) return null;
  const old = new Set(before), now = new Set(after);
  const added = after.filter((line) => !old.has(line)), removed = before.filter((line) => !now.has(line));
  if (after.length < 6 || added.length + removed.length > after.length * 0.6) return null;
  return { added, removed };
}

module.exports = { MAX_CHARS, elementLines, ocrLines, windowsLine, changes, settle, fit, middle, labelOf };
