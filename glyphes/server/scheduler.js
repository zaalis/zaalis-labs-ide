'use strict';
// Reminders and recurring missions. A job is claimed before it runs, so a
// restart in the middle never fires it twice; repeating jobs are moved to
// their next date in the same step.
const db = require('./db');
const agent = require('./agent');
const push = require('./push');
const events = require('./events');
const inbox = require('./inbox');
const maintenance = require('./maintenance');
const { nextDue } = require('./schedule-time');

function tick() {
  const now = Date.now();
  // A one-off job of a paused Glyph stays scheduled and runs when it resumes; a
  // repeating one just moves to its next date.
  const due = db.all(`SELECT jobs.*, users.settings FROM jobs JOIN users ON users.id = jobs.user_id JOIN glyphs ON glyphs.id = jobs.glyph_id
    WHERE jobs.status = 'scheduled' AND due_at <= ? AND (glyphs.status != 'paused' OR jobs.repeat IS NOT NULL) ORDER BY due_at LIMIT 20`, now);
  for (const job of due) {
    const payload = db.json(job.payload, {});
    const timeZone = payload.timeZone || db.json(job.settings, {}).timezone || 'Europe/Paris';
    const firstDue = payload.firstDue ?? job.due_at;
    let next = job.repeat ? nextDue(job.due_at, job.repeat, timeZone, firstDue) : null;
    while (next && next <= now) next = nextDue(next, job.repeat, timeZone, firstDue);
    let mission = false;
    db.tx(() => {
      const claimed = next
        ? db.run("UPDATE jobs SET due_at = ?, payload = ? WHERE id = ? AND status = 'scheduled' AND due_at = ?", next,
          JSON.stringify({ ...payload, timeZone, firstDue }), job.id, job.due_at).changes
        : db.run("UPDATE jobs SET status = 'done' WHERE id = ? AND status = 'scheduled'", job.id).changes;
      if (!claimed) return;
      const glyph = db.get('SELECT * FROM glyphs WHERE id = ? AND user_id = ?', job.glyph_id, job.user_id);
      if (!glyph || glyph.status === 'paused') return;
      const late = !next && now - job.due_at > 10 * 60000
        ? `(Prévu le ${new Date(job.due_at).toLocaleString('fr-FR', { timeZone, day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })})` : '';
      if (job.kind === 'message') {
        const text = late ? `${payload.text}\n${late}` : payload.text;
        agent.addMessage(job.user_id, glyph.id, 'assistant', text, { scheduled: true });
        const online = events.online(job.user_id);
        agent.setGlyph(job.user_id, glyph.id, online ? { status: 'done' } : { status: 'done', unread: glyph.unread + 1 });
        push.notify(job.user_id, { title: glyph.name, body: text, glyphId: glyph.id, tag: 'job-' + job.id });
      } else if (job.kind === 'run') {
        const message = agent.addMessage(job.user_id, glyph.id, 'user', `[Mission programmée] ${payload.instruction}${late ? ' ' + late : ''}`, { event: true, label: `Mission programmée : ${payload.instruction}`, ok: true, scheduled: true });
        agent.recordMission(job.user_id, glyph.id, 'scheduled', message.id, payload.external ? { external: true } : undefined);
        mission = true;
      }
    });
    if (mission) agent.wake(job.user_id, job.glyph_id);
  }
}
let timer, dataDir;
function cycle() {
  try { tick(); } catch (error) { console.error('[glyphes] scheduler', error); }
  try { if (dataDir) maintenance.tick(dataDir); } catch (error) { console.error('[glyphes] entretien', error); }
  inbox.tick().catch(error => console.error('[glyphes] inbox scheduler', error));
}
function start(dir) { dataDir = dir; cycle(); timer = setInterval(cycle, 15000); timer.unref(); }
function stop() { clearInterval(timer); }

module.exports = { start, stop, tick, nextDue };
