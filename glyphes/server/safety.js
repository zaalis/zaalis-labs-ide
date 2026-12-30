'use strict';
// Protection against booby-trapped content. Once a Glyph has read something
// written by others (mail, page, file, shared event), that text may try to
// make it leak private data. From then on, writing to an address or opening a
// site that the user never gave needs a tap on "Confirmer", in every mode.
//
// Trusted: what the user typed, the Glyph's mission, the user's own address,
// what the user already confirmed, and the exact links of a web search.
const db = require('./db');

const EXTERNAL = ['gmail_search', 'gmail_read', 'calendar_list', 'notes_list', 'notes_read', 'web_search', 'web_read', 'read_attachment'];

function exposed(userId, glyphId) {
  const marks = EXTERNAL.map(() => '?').join(',');
  return !!(db.get(`SELECT 1 FROM messages WHERE glyph_id = ? AND user_id = ? AND role = 'tool' AND json_extract(data, '$.tool') IN (${marks}) LIMIT 1`, glyphId, userId, ...EXTERNAL)
    || db.get("SELECT 1 FROM messages WHERE glyph_id = ? AND user_id = ? AND role = 'user' AND json_extract(data, '$.files') IS NOT NULL LIMIT 1", glyphId, userId)
    || db.get('SELECT 1 FROM pins WHERE glyph_id = ? AND user_id = ? LIMIT 1', glyphId, userId)
    || db.get('SELECT 1 FROM memories WHERE glyph_id = ? AND user_id = ? AND external = 1 LIMIT 1', glyphId, userId));
}

// Words that really come from the user: typed messages and the Glyph's mission.
function userWords(userId, glyph) {
  const typed = db.all(`SELECT content FROM messages WHERE glyph_id = ? AND user_id = ? AND role = 'user'
    AND json_extract(COALESCE(data, '{}'), '$.event') IS NULL AND json_extract(COALESCE(data, '{}'), '$.hidden') IS NULL
    ORDER BY created_at DESC LIMIT 500`, glyph.id, userId).map(r => r.content);
  const rules = db.all('SELECT query, instruction FROM inbox_rules WHERE glyph_id = ? AND user_id = ?', glyph.id, userId).map(r => `${r.query} ${r.instruction}`);
  return [glyph.instructions, ...rules, ...typed].join('\n').toLowerCase();
}
const confirmedArgs = (userId, tool) => db.all("SELECT args FROM actions WHERE user_id = ? AND tool = ? AND status = 'done'", userId, tool).map(r => db.json(r.args, {}));

const addresses = (text) => String(text || '').toLowerCase().match(/[^\s<>,;:"'()[\]]+@[^\s<>,;:"'()[\]]+/g) || [];
const trimDot = (s) => s.replace(/\.+$/, '');
function newRecipients(userId, glyph, args) {
  const wanted = [args.to, args.cc].flatMap(addresses).map(trimDot);
  if (!wanted.length) return ['destinataire inconnu'];
  const me = (db.get('SELECT email FROM users WHERE id = ?', userId) || {}).email;
  const known = new Set([me, userWords(userId, glyph), ...confirmedArgs(userId, 'gmail_send').flatMap(a => [a.to, a.cc])].flatMap(addresses).map(trimDot));
  return [...new Set(wanted.filter(a => !known.has(a)))];
}

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const canonical = (url) => { try { const u = new URL(url); u.hash = ''; return u.href; } catch { return ''; } };
function knownSite(userId, glyph, url) {
  const host = hostOf(url), wanted = canonical(url);
  if (!host) return true;                                       // an invalid address fails on its own
  const named = userWords(userId, glyph).match(/(?<![@\w.-])(?:[a-z0-9-]+\.)+[a-z]{2,}/g) || [];
  if (named.some(h => h.replace(/^www\./, '') === host)) return true;
  if (confirmedArgs(userId, 'web_read').some(a => hostOf(a.url) === host)) return true;
  return db.all("SELECT content FROM messages WHERE glyph_id = ? AND user_id = ? AND role = 'tool' AND json_extract(data, '$.tool') = 'web_search' ORDER BY created_at DESC LIMIT 40", glyph.id, userId)
    .some(r => [].concat(db.json(r.content, [])).some(hit => hit && hit.url && canonical(hit.url) === wanted));
}

// A sentence for the confirmation card, or null when nothing special is needed.
function risk(userId, glyph, tool, args, external = false) {
  if (!['gmail_send', 'web_read'].includes(tool.name)) return null;
  if (!external && !exposed(userId, glyph.id)) return null;
  if (tool.name === 'gmail_send') {
    const fresh = newRecipients(userId, glyph, args);
    return fresh.length ? `Nouveau destinataire : ${fresh.join(', ')}. Vérifie-le, car ce Glyphe a lu du contenu externe.` : null;
  }
  return knownSite(userId, glyph, args.url) ? null : `Tu n’as pas cité ce site (${hostOf(args.url)}), et ce Glyphe a lu du contenu externe. Vérifie que l’adresse ne contient rien de privé. Une fois confirmé, le site sera accepté.`;
}

module.exports = { risk, exposed, EXTERNAL };
