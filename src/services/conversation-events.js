'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { safeKey } = require('./json-store');

class ConversationEvents {
  constructor(directory) {
    this.directory = directory;
    this.sequences = new Map();
    this.queues = new Map();
    this._dirReady = false;
    this._dirPromise = null;
  }
  file(user, kind, id) { return path.join(this.directory, `${safeKey(`${user}:${kind}:${id}`)}.jsonl`); }
  _ensureDir() {
    if (this._dirReady) return Promise.resolve();
    if (!this._dirPromise) {
      this._dirPromise = fs.promises.mkdir(this.directory, { recursive: true })
        .then(() => { this._dirReady = true; })
        .catch((error) => { this._dirPromise = null; throw error; });
    }
    return this._dirPromise;
  }
  _enqueue(file, frame) {
    let q = this.queues.get(file);
    if (!q) {
      q = { pending: [], flushing: [], draining: null };
      this.queues.set(file, q);
    }
    q.pending.push({ frame, line: JSON.stringify(frame) + '\n' });
    if (!q.draining) {
      const promise = this._drain(file, q);
      promise.catch(() => {});
      q.draining = promise;
    }
  }
  async _drain(file, q) {
    try {
      await this._ensureDir();
      while (q.pending.length > 0) {
        q.flushing = q.pending.splice(0, q.pending.length);
        const payload = q.flushing.map((item) => item.line).join('');
        await fs.promises.appendFile(file, payload, { mode: 0o600 });
        q.flushing = [];
      }
    } finally {
      q.flushing = [];
      q.draining = null;
      if (!q.pending.length) this.queues.delete(file);
    }
  }
  async flush(user, kind, id) {
    if (user !== undefined && kind !== undefined && id !== undefined) {
      const file = this.file(user, kind, id);
      while (true) {
        const q = this.queues.get(file);
        if (!q || !q.draining) break;
        await q.draining;
      }
      return;
    }
    while (true) {
      const active = [...this.queues.values()].map((q) => q.draining).filter(Boolean);
      if (!active.length) break;
      await Promise.all(active);
    }
  }
  append(user, kind, id, turnId, event) {
    const file = this.file(user, kind, id);
    let sequence = this.sequences.get(file);
    if (sequence === undefined) sequence = this.list(user, kind, id, 0).lastSeq;
    const frame = { seq: sequence + 1, turnId, at: Date.now(), event };
    this.sequences.set(file, frame.seq);
    this._enqueue(file, frame);
    return frame.seq;
  }
  list(user, kind, id, fromSeq = 0, limit = 1000) {
    const file = this.file(user, kind, id), events = []; let lastSeq = 0;
    const q = this.queues.get(file);
    const buffered = q ? [...q.flushing, ...q.pending] : [];
    const maxEvents = Math.min(1000, Math.max(1, Number(limit) || 1000));
    const minSeq = Number(fromSeq || 0);
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!buffered.length) return { events, lastSeq };
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let frame; try { frame = JSON.parse(line); } catch { continue; } // interrupted final append
      lastSeq = Math.max(lastSeq, Number(frame.seq) || 0);
      if (frame.seq > minSeq && events.length < maxEvents) events.push(frame);
    }
    for (const item of buffered) {
      const frame = item.frame;
      const seq = Number(frame.seq) || 0;
      if (seq <= lastSeq) continue;
      lastSeq = seq;
      if (seq > minSeq && events.length < maxEvents) events.push(frame);
    }
    return { events, lastSeq, nextSeq: events.at(-1)?.seq || Number(fromSeq) || 0 };
  }
}
module.exports = { ConversationEvents };
