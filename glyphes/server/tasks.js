'use strict';
// The "Tâches" window: what was asked of the Glyphs, what each one is doing,
// and what is programmed for later.
const db = require('./db');
const events = require('./events');

const clean = (text) => String(text || '').replace(/^\[Mission (programmée|déclenchée par Gmail)\]\s*/, '').trim();

function view(mission) {
  const state = db.json(mission.checkpoint, {});
  if (!state.goalId || mission.reason === 'intro') return null;
  const goal = db.get('SELECT content, data FROM messages WHERE id = ? AND user_id = ?', state.goalId, mission.user_id);
  if (!goal) return null;
  const data = db.json(goal.data, {});
  if (data.hidden) return null;
  return {
    id: mission.id, glyphId: mission.glyph_id, reason: mission.reason, status: mission.status, createdAt: mission.created_at,
    prompt: clean(goal.content) || (data.files || []).map(f => f.name).join(', '),
    files: (data.files || []).length,
    steps: (state.steps || []).slice(-40),
    reply: state.reply || '',
  };
}

function list(userId) {
  const active = db.all("SELECT * FROM missions WHERE user_id = ? AND status IN ('queued','running','waiting') ORDER BY created_at DESC LIMIT 30", userId);
  const recent = db.all("SELECT * FROM missions WHERE user_id = ? AND status NOT IN ('queued','running','waiting') AND reason != 'intro' ORDER BY created_at DESC LIMIT 15", userId);
  const jobs = db.all("SELECT id, glyph_id, kind, payload, due_at, repeat FROM jobs WHERE user_id = ? AND status = 'scheduled' ORDER BY due_at LIMIT 50", userId)
    .map(j => { const p = db.json(j.payload, {}); return { id: j.id, glyphId: j.glyph_id, kind: j.kind, prompt: p.instruction || p.text || '', at: j.due_at, repeat: j.repeat, timeZone: p.timeZone }; });
  const rules = db.all('SELECT id, glyph_id, query, instruction FROM inbox_rules WHERE user_id = ?', userId)
    .map(r => ({ id: r.id, glyphId: r.glyph_id, kind: 'inbox', prompt: r.instruction, query: r.query }));
  return { active: active.map(view).filter(Boolean), recent: recent.map(view).filter(Boolean), scheduled: jobs.concat(rules) };
}

// Stops one task: queued work is dropped, a running one stops before its next step.
function cancel(userId, id) {
  const mission = db.get("SELECT * FROM missions WHERE id = ? AND user_id = ? AND status IN ('queued','running','waiting')", id, userId);
  if (!mission) return null;
  db.tx(() => {
    db.run("UPDATE missions SET status = 'cancelled' WHERE id = ?", id);
    db.run("UPDATE actions SET status = 'expired', decided_at = ? WHERE run_id = ? AND status = 'pending'", db.now(), id);
  });
  events.emit(userId, 'task', { glyphId: mission.glyph_id });
  return mission;
}

module.exports = { list, cancel };
