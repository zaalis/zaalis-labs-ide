// @ts-check
'use strict';

// One build, from the project on this PC to the files in dist-mac. The Mac
// does the work on its own: losing the link, or closing Zaalis, only stops
// the news of it, and `resume` picks them up again.

const fs = require('node:fs');
const path = require('node:path');
const { MacError } = require('./errors');
const { parsePairs } = require('./toolchain');
const { push, results, fetch } = require('./transfer');
const { LogReader, cause, errorLine, excerpt } = require('./log');

const OUTPUT = 'dist-mac';
// The network or the Mac is away: worth trying again. A changed host key, a
// refused key or a full disk is not.
const AWAY = new Set(['connection_lost', 'unreachable', 'name_unknown', 'login_disabled']);
const PAUSES = [1000, 2000, 5000, 10000, 15000];

class Stopped extends Error { constructor() { super('Compilation arrêtée.'); this.code = 'stopped'; } }

const stamp = (date) => { const two = (value) => String(value).padStart(2, '0'); return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}_${two(date.getHours())}-${two(date.getMinutes())}-${two(date.getSeconds())}`; };

// dist-mac/<date>/ in the project. A link there could send files elsewhere.
function outputFolder(root, date = new Date()) {
  const base = path.join(root, OUTPUT);
  const found = fs.lstatSync(base, { throwIfNoEntry: false });
  if (found && !found.isDirectory()) throw new MacError('bad_output', { message: `« ${OUTPUT} » existe déjà et n’est pas un dossier normal.` });
  let folder = path.join(base, stamp(date));
  for (let n = 2; fs.existsSync(folder); n++) folder = path.join(base, `${stamp(date)}_${n}`);
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

class Build {
  /**
   * @param {{
   *   link: any, mac: any, key: string, id: string, root: string, limit: number,
   *   plan?: (() => Promise<{ snapshot: any, plan: any }>) | null,
   *   update?: (values: Record<string, any>) => void, onLog?: (text: string) => void, onRestart?: () => void,
   *   patience?: number, pauses?: number[], output?: string,
   * }} options `plan` answers what to send and to run, or refuses.
   */
  constructor({ link, mac, key, id, root, limit, plan = null, update = () => {}, onLog = () => {}, onRestart = () => {}, patience = 15 * 60000, pauses = PAUSES, output = '' }) {
    this.link = link; this.mac = mac; this.key = key; this.id = id; this.root = root; this.limit = limit; this.plan = plan;
    this.update = update; this.onLog = onLog; this.onRestart = onRestart; this.patience = patience; this.pauses = pauses; this.output = output;
    this.launched = false; this.waiting = false; this.detached = false;
    this.halt = new AbortController();
    this.stopped = false;
    this.lines = /** @type {string[]} */ ([]);
  }

  stop() { this.stopped = true; this.halt.abort(); }
  // Zaalis closes: the build is left alone on the Mac.
  detach() { this.detached = true; this.halt.abort(); }
  check() { if (this.stopped || this.detached) throw new Stopped(); }
  pause(ms) {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.halt.signal.removeEventListener('abort', done); resolve(undefined); };
      const timer = setTimeout(done, ms);
      this.halt.signal.addEventListener('abort', done, { once: true });
      if (this.halt.signal.aborted) done();
    });
  }

  // Tries again while the Mac is away, for as long as `patience` without any
  // progress. `work` starts from what the previous attempt achieved.
  async insist(work, patience = this.patience) {
    let since = 0, attempt = 0;
    for (;;) {
      this.check();
      const progress = () => { since = 0; attempt = 0; if (this.waiting) { this.waiting = false; this.update({ waiting: null }); } };
      try { const value = await work(progress); progress(); return value; }
      catch (error) {
        this.check();
        if (!AWAY.has(error.code) || error.exit !== undefined) throw error;
        since = since || Date.now();
        if (Date.now() - since > patience) throw error;
        this.waiting = true;
        this.update({ waiting: { code: error.code, message: error.message } });
        await this.pause(this.pauses[Math.min(attempt++, this.pauses.length - 1)]);
      }
    }
  }

  async run() {
    try {
      const plan = await this.send();
      await this.launch(plan);
      return await this.finish();
    } catch (error) { return this.failed(error); }
  }
  // After Zaalis was closed: the build has gone on, or is over, on the Mac.
  async resume() {
    try { return await this.finish(); } catch (error) { return this.failed(error); }
  }
  async failed(error) {
    if (this.detached) return { state: 'detached', launched: this.launched };
    const aborted = this.stopped || error.code === 'stopped';
    if (aborted) return { state: 'stopped', code: 'stopped', message: 'Compilation arrêtée.', cleanStop: await this.stopRemote() };
    return { state: 'failed', code: error.code || 'failed', message: error.message, fix: error.fix || '', detail: error.detail || '', error: errorLine(this.lines), excerpt: excerpt(this.lines) };
  }
  // False when the Mac could not be told: to be done when it comes back.
  async stopRemote() {
    if (!this.launched) return true;
    try { await this.link.run(this.mac, 'stop', [this.key, this.id], { timeout: 25000 }); return true; } catch { return false; }
  }

  async send() {
    const signal = this.halt.signal;
    for (let attempt = 0; ; attempt++) {
      this.update({ state: 'preparing', progress: null });
      if (!this.plan) throw new MacError('no_recipe');
      const { snapshot, plan } = await this.plan();
      this.check();
      try {
        this.update({ state: 'sending', progress: null });
        await this.insist((progress) => push(this.link, this.mac, this.key, snapshot, { signal, onProgress: (done, total) => { if (done) progress(); this.update({ progress: total ? { done, total } : null }); } }));
        return plan;
      } catch (error) {
        // The user goes on working: what is sent must be one coherent state.
        if (error.code !== 'project_moved' || attempt >= 4) throw error;
        await this.pause(1500);
      }
    }
  }

  // A locked keychain is told at once, not after an hour of building.
  // For iOS, Xcode may still create the missing certificate by itself.
  async canSign({ identity, platform }, signal) {
    const { signing } = parsePairs(await this.insist(async () => (await this.link.run(this.mac, 'signing', [identity === '-' || platform === 'ios' ? '' : identity], { signal, timeout: 60000 })).stdout.toString()));
    if (signing === 'keychain_locked' || (signing === 'no_identity' && platform !== 'ios')) throw new MacError(signing);
  }
  async launch(plan) {
    const signal = this.halt.signal, place = [this.key, this.id];
    this.update({ state: 'starting', progress: null });
    if (plan.signing && plan.signing !== 'none') await this.canSign(plan, signal);
    await this.insist(async () => {
      await this.link.run(this.mac, 'put', [...place, 'command.sh'], { input: plan.script, signal });
      await this.link.run(this.mac, 'put', [...place, 'artifacts'], { input: plan.artifacts, signal });
    });
    for (;;) {
      // From here the Mac may be building even if its answer never arrives.
      this.launched = true;
      const answer = await this.insist(async () => (await this.link.run(this.mac, 'start', [...place, String(this.limit)], { signal })).stdout.toString().trim());
      if (answer === 'started') return;
      if (!answer.startsWith('busy')) throw new MacError('connection_lost', { detail: answer.slice(0, 200) });
      this.launched = false;
      this.update({ state: 'waiting', other: answer.slice(5).split('/')[0] });
      await this.pause(this.pauses[2] || 5000);
      this.check();
    }
  }

  async status() { return parsePairs((await this.link.run(this.mac, 'status', [this.key, this.id], { signal: this.halt.signal })).stdout.toString()); }

  async finish() {
    const signal = this.halt.signal, place = [this.key, this.id];
    this.launched = true;
    this.update({ state: 'building', progress: null });
    // Replayed from its start: the log here is always the whole log.
    this.onRestart();
    const reader = new LogReader({ onText: (text) => this.onLog(text) });
    this.lines = reader.lines;
    let received = 0;
    // The Mac enforces the limit; here it only bounds the silence.
    const status = await this.insist(async (progress) => {
      const first = await this.status();
      progress();
      if (first.state === 'none') throw new MacError('build_lost');
      if (first.stage === 'collecting') this.update({ stage: 'collecting' });
      await this.link.run(this.mac, 'follow', [...place, String(received)], { timeout: 0, signal, onData: (chunk) => { received += chunk.length; progress(); reader.push(chunk); } });
      const now = await this.status();
      if (now.state === 'running') throw new MacError('connection_lost');
      return now;
    }, Math.max(this.patience, (this.limit + 3600) * 1000));
    reader.end();
    this.check();
    const known = cause(reader.lines);
    if (status.state === 'lost') throw new MacError('build_lost');
    if (status.result === 'stopped') throw new Stopped();
    if (status.result === 'timeout') throw new MacError('timeout');
    if (status.result === 'collect_failed') throw new MacError(known || 'collect_failed', known ? {} : { message: 'La compilation a réussi, mais les fichiers n’ont pas pu être rassemblés sur le Mac.' });
    if (status.result !== 'ok') throw new MacError(known || 'build_failed', { detail: `code ${status.exit || '?'}` });
    return this.collect();
  }

  async collect() {
    const signal = this.halt.signal;
    this.update({ state: 'fetching', stage: '', progress: null });
    const files = await this.insist(() => results(this.link, this.mac, this.key, this.id));
    if (!files.length) throw new MacError('no_artifact');
    if (!this.output || !fs.existsSync(this.output)) { this.output = outputFolder(this.root); this.update({ output: this.output }); }
    const total = files.reduce((sum, file) => sum + file.size, 0);
    let before = 0;
    for (const file of files) {
      await this.insist((progress) => fetch(this.link, this.mac, this.key, this.id, file, this.output, { signal, onProgress: (done) => { if (done) progress(); this.update({ progress: total ? { done: before + done, total } : null }); } }));
      before += file.size;
    }
    fs.writeFileSync(path.join(this.output, 'SHA256SUMS.txt'), files.map((file) => `${file.sha}  ${file.name}\n`).join(''));
    return { state: 'done', output: this.output, files: files.map(({ name, size, sha }) => ({ name, size, sha })) };
  }
}

module.exports = { Build, Stopped, outputFolder, OUTPUT, AWAY };
