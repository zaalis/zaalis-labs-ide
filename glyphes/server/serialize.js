'use strict';
// A tool result as the model receives it: always valid JSON, whatever its size.
// Long texts and lists are shortened from the inside, never cut mid-document.
const LIMIT = 24000;
const LEVELS = [[20000, 200], [12000, 120], [6000, 60], [2500, 30], [900, 20], [300, 10], [100, 5]];

function trim(value, chars, items) {
  if (typeof value === 'string') return value.length > chars ? `${value.slice(0, chars)}… [texte raccourci : relis la source si besoin]` : value;
  if (Array.isArray(value)) {
    const kept = value.slice(0, items).map(v => trim(v, chars, items));
    return value.length > items ? [...kept, `… ${value.length - items} éléments de plus`] : kept;
  }
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, trim(v, chars, items)]));
  return value;
}
function serialize(value, limit = LIMIT) {
  const full = JSON.stringify(value ?? null);
  if (full.length <= limit) return full;
  for (const [chars, items] of LEVELS) {
    const text = JSON.stringify(trim(value, chars, items));
    if (text.length <= limit) return text;
  }
  return JSON.stringify({ truncated: true, note: 'Résultat trop volumineux : précise la demande.' });
}

module.exports = { serialize, LIMIT };
