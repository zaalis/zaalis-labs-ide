// @ts-check
'use strict';

// The « Mac de compilation » of one Zaalis account: its Macs, the agreements
// given, the builds waiting, running and past, and what starts them.
//
// Nothing runs on a Mac without an agreement that names this project, this
// Mac and the exact content of the command and its scripts. That agreement is
// checked again on what is really sent, not on what was shown.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { readJson, writeJson, safeKey, copy } = require('../services/json-store');
const { SshLink, HOST, USER } = require('./ssh');
const { MacError, MESSAGES, describe } = require('./errors');
const { report, chip } = require('./toolchain');
const { ProjectFiles, git } = require('./project-files');
const { Project, detect, choices, preferred, plan: makePlan } = require('./recipes');
const { Presence, road, knock } = require('./presence');
const links = require('./links');
const { Build, OUTPUT } = require('./builder');

const CALM = 30000;
const TICK = 5000;
const RUNS = 20;
const LOG_LIMIT = 30 * 1024 * 1024;
const OVER = new Set(['done', 'failed', 'stopped', 'denied']);
const TRIGGERS = ['auto', 'ask', 'manual'];
const SIGNING = ['none', 'development', 'store'];

const id = () => crypto.randomBytes(8).toString('hex');
const sameFolder = process.platform === 'win32' ? (value) => path.resolve(value).toLowerCase() : (value) => path.resolve(value);
// Readable on the Mac, and unique: two projects may have the same name.
function projectKey(root) {
  const name = path.basename(root).normalize('NFD').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40) || 'projet';
  return `${name}-${safeKey(sameFolder(root)).slice(0, 10)}`;
}

// What the user agrees to must be what is run: characters that hide or
// reorder text on a screen are written out.
const visible = (text) => String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, (char) => `⟨U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`);

class Workshop {
  /** @param {{ directory: string, owner: string, options?: any }} input */
  constructor({ directory, owner, options = {} }) {
    this.directory = directory; this.owner = owner; this.options = options;
    this.now = options.now || Date.now;
    this.file = path.join(directory, 'state.json');
    const saved = readJson(this.file, null) || {};
    this.data = { owner, macs: [], selected: '', settings: { trigger: 'auto', limit: 60 }, projects: {}, approvals: [], runs: [], stops: [], ...saved };
    this.link = options.link || new SshLink({ directory: path.join(directory, 'ssh') });
    this.events = new EventEmitter(); this.events.setMaxListeners(0);
    this.projects = new Map(); this.presences = new Map(); this.builds = new Map(); this.waiting = new Map(); this.lines = new Map(); this.open = new Map();
    this.closed = false; this.last = this.now(); this.changed = null;
    for (const mac of this.data.macs) this.watch(mac);
    this.restore();
    this.cards = options.cards || links.cards;
  }

  // ---- state -------------------------------------------------------------
  save() { if (!this.closed) writeJson(this.file, this.data); }
  // Several changes in a row make one message for the interface.
  announce() {
    if (this.changed || this.closed) return;
    this.changed = setTimeout(() => { this.changed = null; this.events.emit('change'); }, 60);
    this.changed.unref?.();
  }
  keep() { this.save(); this.announce(); }

  mac(macId = this.data.selected) {
    const mac = this.data.macs.find((item) => item.id === macId);
    if (!mac) throw new MacError('no_mac', { status: 409 });
    return mac;
  }
  presence(mac) { return this.presences.get(mac.id); }
  watch(mac) {
    const presence = new Presence({
      link: this.link, mac, now: this.now, cards: () => this.cards?.() || [], ...this.options.presence,
      onMoved: () => this.keep(),
      onTools: (tools) => { mac.tools = tools; mac.name = tools.name || mac.name; mac.checked = this.now(); this.keep(); },
      onChange: (state) => { this.announce(); if (state.status === 'ready') this.returned(mac); if (state.code === 'fingerprint_changed') this.events.emit('alert', { ...state, mac: mac.name }); },
    });
    this.presences.set(mac.id, presence);
    return presence;
  }

  // ---- association -------------------------------------------------------
  // Each Mac found, with the link that leads to it: its addresses are put in
  // the order of preference, so the first one is the one to use.
  async scan() {
    await this.survey();
    const found = await (this.options.browse || require('./mdns').browse)({ wait: 2500 });
    const tryPort = this.options.presence?.knock || knock, roadOf = this.options.presence?.road || road;
    const machines = await Promise.all((found.machines || []).map(async (item) => {
      const ways = new Map();
      if (item.sshPort || item.assistantPort) await Promise.all(item.addresses.map(async (address) => {
        if (await tryPort(address, item.sshPort || item.assistantPort) === 'open') ways.set(address, roadOf(address));
      }));
      const score = (address) => (ways.has(address) ? links.rank(ways.get(address)?.kind) : 9);
      const addresses = [...item.addresses].sort((a, b) => score(a) - score(b));
      const best = ways.get(addresses[0]);
      return { ...item, addresses, link: best?.kind || '', speed: /** @type {any} */ (best)?.speed || '' };
    }));
    machines.sort((a, b) => links.rank(a.link || 'other') - links.rank(b.link || 'other'));
    return { ...found, machines };
  }
  async survey() { if (!this.options.cards) await links.refresh(); }
  // What the machine presents, for the user to compare with their Mac.
  async inspect({ address, port = 22 }) {
    if (!HOST.test(String(address || '')) || !(Number(port) > 0 && Number(port) < 65536)) throw new MacError('name_unknown', { message: 'Adresse du Mac invalide.' });
    return this.link.hostKey({ address, port: Number(port) });
  }
  // ---- association with the Mac assistant ---------------------------------
  assistantFile() { const file = this.options.assistant || path.join(__dirname, 'assistant', 'zaalis-assistant-mac.zip'); return fs.existsSync(file) ? file : ''; }
  async share() {
    const file = this.assistantFile();
    if (!file) throw new MacError('assistant_missing', { status: 404 });
    this.sharing?.stop();
    const { AssistantServer } = require('./assistant-server');
    const sharing = this.sharing = new AssistantServer({ file, ...this.options.share });
    await sharing.start();
    if (!sharing.urls.length) { sharing.stop(); throw new MacError('assistant_no_network'); }
    return this.pairingView();
  }
  stopSharing() { this.sharing?.stop(); this.sharing = null; }
  // The user picked a Mac whose assistant is open.
  pair({ address, port }) {
    if (!HOST.test(String(address || '')) || !(Number(port) > 0 && Number(port) < 65536)) throw new MacError('assistant_away');
    this.stopPairing();
    const { MacPairing } = require('./pairing');
    const pairing = new MacPairing({ address: String(address), port: Number(port), key: this.link.ensureKey(), ...this.options.pairing });
    const current = this.pairing = { pairing, confirmed: false, busy: false, mac: null, error: null };
    pairing.on('change', () => this.finishPairing(current));
    return this.pairingView();
  }
  // « C'est le même code », said on this PC. The Mac asks the same question.
  confirmPairing(code) {
    if (!this.pairing?.pairing.code || this.pairing.pairing.code !== String(code)) throw new MacError('gone', { status: 404, message: 'Cette demande n’est plus d’actualité.' });
    this.pairing.confirmed = true;
    this.finishPairing(this.pairing);
    return this.pairingView();
  }
  async finishPairing(current) {
    if (current !== this.pairing || current.busy || !current.confirmed || current.pairing.state !== 'allowed') return;
    current.busy = true;
    try { current.mac = await this.associate(current.pairing.mac); this.stopSharing(); }
    catch (error) { current.error = error; }
    finally { current.busy = false; }
  }
  stopPairing() { this.pairing?.pairing.cancel(); this.pairing = null; }
  pairingView() {
    const share = this.sharing, current = this.pairing, pairing = current?.pairing, error = current?.error || pairing?.error;
    return {
      assistant: !!this.assistantFile(),
      share: share ? { urls: share.urls, expires: share.expires, sent: share.sent, closed: share.closed } : null,
      pair: current ? { state: current.mac ? 'done' : error ? 'failed' : pairing.state === 'allowed' && current.confirmed ? 'associating' : pairing.state, code: pairing.code, confirmed: current.confirmed, mac: current.mac, error: error ? describe(error) : null } : null,
      now: this.now(),
    };
  }

  // `hostKey` was confirmed by the user, or by the assistant's six digits.
  async associate({ address, port = 22, user, hostKey, password = '', host = '' }) {
    if (!HOST.test(String(address || '')) || !USER.test(String(user || ''))) throw new MacError('name_unknown', { message: 'Adresse ou nom de compte du Mac invalide.' });
    this.link.ensureKey();
    const mac = { id: id(), name: String(host || address).replace(/\.local$/, ''), host: /\.local$/i.test(host) ? host : /\.local$/i.test(address) ? address : '', address: String(address), port: Number(port) || 22, user: String(user), tools: null, added: this.now() };
    this.link.pin(mac, hostKey);
    try {
      if (password) await (this.options.installKey || require('./password').installKeyWithPassword)(this.link, mac, password);
      const { parseProbe } = require('./toolchain');
      const tools = parseProbe((await this.link.run(mac, 'probe', [], { timeout: 60000 })).stdout.toString());
      if (!tools.mac) throw new MacError('not_a_mac');
      mac.tools = tools; mac.name = tools.name || mac.name; mac.host = tools.host ? `${tools.host}.local` : mac.host;
    } catch (error) { this.link.unpin(mac); throw error; }
    // The same Mac associated again: the new link replaces the old one.
    for (const old of this.data.macs.filter((item) => item.user === mac.user && ((mac.host && item.host === mac.host) || item.address === mac.address))) this.forget(old);
    this.data.macs.push(mac); this.data.selected = mac.id;
    const presence = this.watch(mac);
    this.keep();
    await presence.retry();
    return this.describeMac(mac);
  }
  forget(mac) {
    this.link.unpin(mac); this.presences.delete(mac.id);
    this.data.macs = this.data.macs.filter((item) => item !== mac);
    this.data.approvals = this.data.approvals.filter((item) => item.mac !== mac.id);
    this.data.stops = this.data.stops.filter((item) => item.mac !== mac.id);
    if (this.data.selected === mac.id) this.data.selected = this.data.macs[0]?.id || '';
  }
  // Removes the key on both sides. `force`: the Mac cannot be reached any more.
  async dissociate(macId, { force = false } = {}) {
    const mac = this.mac(macId);
    for (const [runId, build] of this.builds) if (build.mac.id === mac.id) await this.stop(runId);
    try { await this.link.run(mac, 'revoke', [this.link.publicKey().split(' ')[1]], { timeout: 20000 }); }
    catch (error) {
      if (!force) throw new MacError(error.code || 'unreachable', { status: 409, message: 'Le Mac ne répond pas : sa copie de la clé ne peut pas être effacée maintenant.', detail: 'force' });
    }
    for (const run of this.data.runs) if (run.mac === mac.id && !OVER.has(run.state)) this.finish(run, { state: 'stopped', code: 'stopped', message: 'Mac dissocié.' });
    this.forget(mac);
    if (!this.data.macs.length) this.link.forgetKey();
    this.keep();
  }
  select(macId) { this.data.selected = this.mac(macId).id; this.keep(); this.presence(this.mac())?.tick({ woke: true }); }
  configure({ trigger, limit }) {
    if (trigger !== undefined) { if (!TRIGGERS.includes(trigger)) throw new MacError('bad_setting', { message: 'Réglage inconnu.' }); this.data.settings.trigger = trigger; }
    if (limit !== undefined) { const minutes = Math.round(Number(limit)); if (!(minutes >= 1 && minutes <= 720)) throw new MacError('bad_setting', { message: 'Durée maximale : de 1 à 720 minutes.' }); this.data.settings.limit = minutes; }
    this.keep();
  }

  // ---- project -----------------------------------------------------------
  project(root) {
    const real = fs.realpathSync(root);
    // Not a project: a whole disk or the personal folder would be sent.
    if (path.dirname(real) === real || sameFolder(real) === sameFolder(os.homedir())) throw new MacError('no_project');
    const key = projectKey(real);
    if (!this.projects.has(key)) this.projects.set(key, { root: real, key, files: new ProjectFiles(real, { scratch: path.join(this.directory, 'projects', key) }), signature: '', changedAt: 0, handled: '', list: null });
    const saved = this.data.projects[key] ||= { root: real, choice: '', commands: {}, signing: 'none', identity: '', team: '', ignore: '' };
    return Object.assign(this.projects.get(key), { saved });
  }
  // From the names of the files, for the menus. The build uses `prepare`.
  async look(project, { fresh = false } = {}) {
    if (project.list && !fresh && this.now() - project.list.at < 10000) return project.list;
    const { entries } = await project.files.list();
    const view = new Project(entries.map((entry) => entry.path), (name) => { try { const file = path.join(project.root, name); return fs.statSync(file).size > 2e6 ? '' : fs.readFileSync(file, 'utf8'); } catch { return ''; } });
    let recipes = [], problem = null;
    try { recipes = detect(view); } catch (error) { problem = describe(error); }
    project.list = { at: this.now(), view, recipes, problem };
    return project.list;
  }
  tools() { try { return this.mac().tools; } catch { return null; } }
  selection(project, list) {
    const offered = choices(list.recipes, this.tools()), saved = project.saved.choice;
    return { offered, choice: offered.some((item) => item.id === saved) || (saved === 'custom' && project.saved.commands.custom) ? saved : preferred(offered, this.tools()) };
  }
  options_(project, choice) {
    const { signing, identity, team, commands } = project.saved, tools = this.tools();
    return { command: commands[choice] || '', signing, identity: identity || tools?.identities[0] || '-', team, tools };
  }
  async setProject(root, { choice, command, signing, identity, team }) {
    const project = this.project(root), saved = project.saved, list = await this.look(project, { fresh: true });
    if (choice !== undefined) {
      if (choice !== 'custom' && !choices(list.recipes, null).some((item) => item.id === choice)) throw new MacError('no_recipe');
      saved.choice = choice;
    }
    if (command !== undefined) {
      const text = String(command).replace(/\r\n/g, '\n').trim(), of = saved.choice || this.selection(project, list).choice || 'custom';
      if (text.length > 8000 || /[\x00-\x08\x0b-\x1f]/.test(text)) throw new MacError('bad_config', { message: 'Commande invalide.' });
      if (text) saved.commands[of] = text; else delete saved.commands[of];
      if (of === 'custom') saved.choice = text ? 'custom' : '';
    }
    if (signing !== undefined) { if (!SIGNING.includes(signing)) throw new MacError('bad_setting', { message: 'Signature inconnue.' }); saved.signing = signing; }
    if (identity !== undefined) saved.identity = String(identity).replace(/[\x00-\x1f]/g, '').slice(0, 200);
    if (team !== undefined) { if (team && !/^[A-Z0-9]{10}$/.test(team)) throw new MacError('bad_setting', { message: 'Un identifiant d’équipe Apple a 10 lettres ou chiffres.' }); saved.team = team; }
    this.keep();
  }

  // The snapshot to send and the plan it gives: read from the same bytes.
  async prepare(project, choice) {
    const snapshot = await project.files.snapshot(), byName = new Map(snapshot.files.map((file) => [file.path, file]));
    const { toLf, sha256 } = require('./project-files');
    const view = new Project(snapshot.files.map((file) => file.path), (name) => {
      const file = byName.get(name);
      if (file.link) return `link ${file.link}`;
      if (file.large) return file.sha;
      let raw; try { raw = fs.readFileSync(file.absolute); } catch { raw = Buffer.alloc(0); }
      const data = file.lf ? toLf(raw) : raw;
      if (sha256(data) !== file.sha) throw new MacError('project_moved', { message: 'Le projet a changé pendant sa lecture.' });
      return data.toString('utf8');
    });
    return { snapshot, plan: makePlan(view, choice, this.options_(project, choice)) };
  }
  async prepareCalmly(project, choice) {
    for (let attempt = 0; ; attempt++) {
      try { return await this.prepare(project, choice); }
      catch (error) { if (error.code !== 'project_moved' || attempt >= 5) throw error; await new Promise((resolve) => setTimeout(resolve, 500)); }
    }
  }

  // ---- agreements --------------------------------------------------------
  approved(project, mac, digest) { return this.data.approvals.some((item) => item.project === project.key && item.mac === mac.id && item.digest === digest); }
  // What differs from the last agreement, to be shown to the user.
  difference(project, mac, plan) {
    const before = this.data.approvals.filter((item) => item.project === project.key && item.mac === mac.id && item.choice === plan.choice).pop();
    if (!before) return null;
    return [...new Set([...Object.keys(before.covered), ...Object.keys(plan.covered)])].filter((name) => before.covered[name] !== plan.covered[name]);
  }
  ask(run, project, mac, plan, reason) {
    return new Promise((resolve) => {
      const changes = this.difference(project, mac, plan);
      const question = { id: id(), run: run.id, root: project.root, project: path.basename(project.root), mac: mac.name, chip: chip(mac.tools?.arch), label: plan.label, command: visible(plan.command), scripts: Object.keys(plan.covered).filter((name) => name !== 'commande').map(visible), changes: changes && changes.map(visible), digest: plan.digest, trigger: run.trigger, reason, signing: plan.signing };
      this.waiting.set(question.id, { question, plan, project, mac, resolve });
      this.announce();
    });
  }
  // The answer of the user: 'once', 'always' or 'no'.
  answer(questionId, answer, digest) {
    const waiting = this.waiting.get(questionId);
    if (!waiting) throw new MacError('gone', { status: 404, message: 'Cette demande n’est plus d’actualité.' });
    if (!['once', 'always', 'no'].includes(answer)) throw new MacError('bad_setting', { message: 'Réponse inconnue.' });
    if (answer !== 'no' && digest !== waiting.question.digest) throw new MacError('project_changed', { status: 409 });
    this.waiting.delete(questionId);
    if (answer === 'always') this.remember(waiting.project, waiting.mac, waiting.plan);
    waiting.resolve(answer);
    this.keep();
  }
  remember(project, mac, plan) {
    const others = this.data.approvals.filter((item) => !(item.project === project.key && item.mac === mac.id && item.digest === plan.digest));
    this.data.approvals = [...others, { project: project.key, mac: mac.id, digest: plan.digest, choice: plan.choice, covered: plan.covered, at: this.now() }].slice(-300);
  }
  forgetApprovals(root) { const { key } = this.project(root); this.data.approvals = this.data.approvals.filter((item) => item.project !== key); this.keep(); }

  // ---- builds ------------------------------------------------------------
  active() { return this.data.runs.filter((run) => !OVER.has(run.state)); }
  run(runId) { const run = this.data.runs.find((item) => item.id === runId); if (!run) throw new MacError('gone', { status: 404, message: 'Compilation inconnue.' }); return run; }
  /**
   * Starts a build, or answers the one already waiting for this project.
   * `agreed`: the digest of a plan the caller already got an agreement for.
   */
  async request(root, { choice = '', trigger = 'user', agreed = '', reason = '' } = {}) {
    const mac = this.mac(), project = this.project(root);
    if (!choice) choice = this.selection(project, await this.look(project, { fresh: true })).choice;
    if (!choice) throw project.list?.problem ? new MacError('bad_config', { detail: project.list.problem.detail }) : new MacError('no_recipe');
    const same = this.active().find((run) => run.project === project.key && run.choice === choice && ['approval', 'queued'].includes(run.state));
    if (same && !agreed) return same;
    const run = { id: id(), project: project.key, root: project.root, name: path.basename(project.root), mac: mac.id, macName: mac.name, choice, label: '', trigger, agreed, state: 'queued', created: this.now(), started: 0, ended: 0, progress: null, output: '', files: [], error: '', code: '', message: '', fix: '', excluded: [] };
    this.data.runs.push(run);
    this.trim();
    this.keep();
    this.begin(run, project, mac, reason).catch((error) => this.finish(run, { state: 'failed', ...describe(error) }));
    return run;
  }
  async begin(run, project, mac, reason = '') {
    const first = await this.prepareCalmly(project, run.choice);
    run.label = first.plan.label;
    if (OVER.has(run.state)) return;
    if (!await this.agree(run, project, mac, first.plan, reason)) return;
    this.patch(run, { state: 'queued' });
    this.pump();
  }
  // True once this exact plan is allowed. The build does not wait in line
  // while the question is on screen.
  async agree(run, project, mac, plan, reason = '') {
    if (plan.digest === run.agreed || (reason !== 'trigger' && this.approved(project, mac, plan.digest))) return true;
    this.patch(run, { state: 'approval' });
    const answer = await this.ask(run, project, mac, plan, reason);
    if (OVER.has(run.state)) return false;
    if (answer === 'no') { this.finish(run, { state: 'denied', code: 'denied', message: MESSAGES.denied[0], fix: MESSAGES.denied[1] }); return false; }
    run.agreed = plan.digest;
    this.patch(run, { state: 'preparing' });
    return true;
  }

  // One build at a time; the others keep their order.
  pump() {
    if (this.closed || this.builds.size) return;
    const run = this.data.runs.find((item) => item.state === 'queued' && item.label !== '');
    if (!run) return;
    const mac = this.data.macs.find((item) => item.id === run.mac);
    if (!mac) { this.finish(run, { state: 'failed', ...describe(new MacError('no_mac')) }); return; }
    this.start(run, mac, false);
  }
  start(run, mac, resuming) {
    const project = this.project(run.root), log = this.logFile(run);
    let size = 0, pending = '';
    const lines = this.lines.set(run.id, []).get(run.id);
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const flush = () => { if (pending) { fs.appendFileSync(log, pending); pending = ''; } };
    const build = new Build({
      link: this.link, mac, key: project.key, id: run.id, root: project.root, limit: this.data.settings.limit * 60, output: run.output, ...this.options.build,
      plan: async () => {
        const made = await this.prepareCalmly(project, run.choice);
        run.excluded = made.snapshot.excluded.slice(0, 100); run.fingerprint = made.snapshot.fingerprint;
        // The project may have moved since the question: a new command or
        // script needs its own agreement.
        if (await this.agree(run, project, mac, made.plan)) return made;
        throw new MacError('denied');
      },
      update: (values) => this.patch(run, values),
      onRestart: () => { size = 0; pending = ''; lines.length = 0; fs.writeFileSync(log, ''); this.events.emit('log', { run: run.id, reset: true, text: '' }); },
      onLog: (text) => {
        lines.push(text);
        if (size < LOG_LIMIT) { size += text.length; pending += text; if (pending.length > 65536) flush(); }
        this.events.emit('log', { run: run.id, text });
      },
    });
    this.builds.set(run.id, build);
    if (!run.started) run.started = this.now();
    this.keep();
    (resuming ? build.resume() : build.run()).then((result) => {
      flush();
      this.builds.delete(run.id); this.lines.delete(run.id);
      if (result.state === 'detached') return;
      if (OVER.has(run.state)) return;
      const { excerpt = '', cleanStop = true, ...rest } = result;
      if (!cleanStop) this.data.stops.push({ mac: mac.id, project: project.key, run: run.id });
      this.finish(run, { ...rest, excerpt });
    }).catch((error) => { this.builds.delete(run.id); this.finish(run, { state: 'failed', ...describe(error) }); }).finally(() => { if (!this.closed) this.pump(); });
  }
  patch(run, values) {
    if (OVER.has(run.state)) return;
    const before = run.state;
    Object.assign(run, values);
    if (run.state !== before && values.state) { run.since = this.now(); this.save(); }
    this.announce();
  }
  finish(run, values) {
    if (OVER.has(run.state)) return;
    Object.assign(run, { progress: null, waiting: null, stage: '' }, values, { ended: this.now() });
    for (const [key, item] of this.waiting) if (item.question.run === run.id) { this.waiting.delete(key); item.resolve('no'); }
    if (run.state === 'done') this.askIgnore(run).catch(() => { /* not a repository: nothing to ignore */ });
    this.keep();
    this.events.emit('finished', copy(run));
  }
  async stop(runId) {
    const run = this.run(runId), build = this.builds.get(runId);
    if (OVER.has(run.state)) return;
    // Waiting for an answer inside a build, or not started yet.
    if (!build || run.state === 'approval') {
      if (build) build.stop();
      this.finish(run, { state: 'stopped', code: 'stopped', message: 'Compilation arrêtée.' });
      return;
    }
    this.patch(run, { stopping: true });
    build.stop();
  }
  trim() {
    const over = this.data.runs.filter((run) => OVER.has(run.state)), extra = over.slice(0, Math.max(0, this.data.runs.length - RUNS));
    for (const run of extra) fs.rmSync(this.logFile(run), { force: true });
    this.data.runs = this.data.runs.filter((run) => !extra.includes(run));
  }
  logFile(run) { return path.join(this.directory, 'logs', `${run.id}.log`); }
  // The end of the log, already without secrets.
  log(runId, limit = 400000) {
    const run = this.run(runId), live = this.lines.get(run.id);
    if (live) return live.join('').slice(-limit);
    try {
      const file = this.logFile(run), size = fs.statSync(file).size, handle = fs.openSync(file, 'r');
      try { const part = Buffer.alloc(Math.min(size, limit)); fs.readSync(handle, part, 0, part.length, size - part.length); return part.toString('utf8'); } finally { fs.closeSync(handle); }
    } catch { return ''; }
  }

  // Zaalis was closed: what had reached the Mac is followed again, the rest
  // goes back in line with the agreement it already had.
  restore() {
    for (const run of this.data.runs) {
      if (OVER.has(run.state)) continue;
      run.waiting = null; run.stopping = false; run.progress = null;
      if (['starting', 'building', 'fetching'].includes(run.state)) run.resume = true;
      else if (run.state === 'approval') this.finish(run, { state: 'stopped', code: 'stopped', message: 'Zaalis a été fermé avant votre réponse.' });
      else run.restart = true;
    }
  }
  returned(mac) {
    for (const item of this.data.stops.filter((stop) => stop.mac === mac.id)) {
      this.link.run(mac, 'stop', [item.project, item.run], { timeout: 25000 }).then(() => { this.data.stops = this.data.stops.filter((stop) => stop !== item); this.save(); }, () => { /* next time it answers */ });
    }
    for (const run of this.data.runs.filter((item) => item.mac === mac.id && !OVER.has(item.state))) {
      if (run.resume && !this.builds.has(run.id)) { run.resume = false; this.start(run, mac, true); }
      else if (run.restart) {
        run.restart = false;
        try { this.begin(run, this.project(run.root), mac).catch((error) => this.finish(run, { state: 'failed', ...describe(error) })); } catch (error) { this.finish(run, { state: 'failed', ...describe(error) }); }
      }
    }
    this.pump();
  }

  // ---- .gitignore --------------------------------------------------------
  async askIgnore(run) {
    const project = this.project(run.root);
    if (project.saved.ignore || !(await this.isRepository(project)) || await this.ignored(project)) return;
    project.saved.ignore = 'ask'; this.keep();
  }
  isRepository(project) { return git(project.root, ['rev-parse', '--is-inside-work-tree']).then((text) => text.trim() === 'true', () => false); }
  ignored(project) { return git(project.root, ['check-ignore', '-q', `${OUTPUT}/zaalis`]).then(() => true, () => false); }
  async setIgnore(root, yes) {
    const project = this.project(root);
    if (yes && !await this.ignored(project)) {
      const file = path.join(project.root, '.gitignore');
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new MacError('bad_config', { message: 'Le .gitignore de ce projet est un lien : modifiez-le à la main.' });
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '', eol = text.includes('\r\n') ? '\r\n' : '\n';
      const settled = project.handled && (await project.files.signature()).signature === project.handled;
      fs.appendFileSync(file, `${text && !text.endsWith('\n') ? eol : ''}${OUTPUT}/${eol}`);
      // Our own line is not a change of the project to build again.
      if (settled) project.handled = (await project.files.signature()).signature;
    }
    project.saved.ignore = yes ? 'yes' : 'no'; this.keep();
  }

  // ---- what starts a build on its own ------------------------------------
  // A window of the IDE shows this project. Answers the function to call when
  // it is closed.
  opened(root) {
    if (!root) return () => {};
    let project; try { project = this.project(root); } catch { return () => {}; }
    this.open.set(project.key, (this.open.get(project.key) || 0) + 1);
    let over = false;
    return () => { if (over) return; over = true; const left = (this.open.get(project.key) || 1) - 1; if (left > 0) this.open.set(project.key, left); else this.open.delete(project.key); };
  }
  async tick() {
    if (this.closed) return;
    const now = this.now(), woke = now - this.last > TICK * 5;
    this.last = now;
    // Nobody looks and nothing runs: the network is left alone.
    if (!this.open.size && !this.events.listenerCount('change') && !this.active().length && !this.data.stops.length) return;
    await this.survey();
    await Promise.all([...this.presences.values()].map((presence) => (presence.mac.id === this.data.selected || this.active().some((run) => run.mac === presence.mac.id) || this.data.stops.some((stop) => stop.mac === presence.mac.id) ? presence.tick({ woke }) : undefined)));
    if (this.data.settings.trigger === 'manual' || !this.data.selected || !this.presences.get(this.data.selected)?.ready) return;
    for (const key of this.open.keys()) {
      const project = this.projects.get(key);
      if (project && !project.looking) { project.looking = true; await this.notice(project).catch(() => { /* folder being moved or removed: seen at the next turn */ }).finally(() => { project.looking = false; }); }
    }
  }
  // Once for each state of the project, after 30 seconds without a change.
  // A state that failed is not tried again: only a change, or the user, does.
  async notice(project) {
    // A very large folder is looked at less often: at most a tenth of the time.
    const begun = Date.now();
    if (begun < (project.rest || 0)) return;
    const { signature, latest } = await project.files.signature(), now = this.now();
    project.rest = Date.now() + Math.max(0, (Date.now() - begun) * 10 - TICK);
    if (signature !== project.signature) { project.changedAt = project.signature ? now : Math.min(now, latest); project.signature = signature; }
    if (signature === project.handled || now - project.changedAt < CALM) return;
    if (this.active().some((run) => run.project === project.key)) return;
    const saved = project.saved, mac = this.mac();
    const { choice } = this.selection(project, await this.look(project, { fresh: true }));
    if (!choice) { project.handled = signature; return; }
    const { snapshot, plan } = await this.prepare(project, choice);
    project.handled = signature;
    const state = `${mac.id} ${choice} ${snapshot.fingerprint} ${plan.digest}`;
    if (saved.tried === state) return;
    const allowed = this.approved(project, mac, plan.digest);
    if (this.data.settings.trigger === 'ask' || !allowed) {
      // Never seen, or changed since: one question, not one for each save.
      if (!allowed && this.data.settings.trigger !== 'ask' && saved.asked === `${mac.id} ${plan.digest}`) return;
      saved.asked = `${mac.id} ${plan.digest}`; saved.tried = state; this.save();
      await this.request(project.root, { choice, trigger: 'auto', reason: this.data.settings.trigger === 'ask' ? 'trigger' : '' });
      return;
    }
    saved.tried = state; this.save();
    await this.request(project.root, { choice, trigger: 'auto' });
  }

  // ---- for the interface -------------------------------------------------
  describeMac(mac) {
    const presence = this.presence(mac)?.state || { status: 'unknown' };
    const used = presence.status === 'ready' ? (this.options.presence?.road || road)(mac.address) : null;
    return { id: mac.id, name: mac.name, host: mac.host, address: mac.address, via: used?.kind || '', speed: /** @type {any} */ (used)?.speed || '', user: mac.user, selected: mac.id === this.data.selected, chip: chip(mac.tools?.arch), arch: mac.tools?.arch || '', macos: mac.tools?.macos || '', xcode: mac.tools?.xcode || '', node: mac.tools?.node || '', rust: mac.tools?.cargo || '', freeBytes: mac.tools?.freeBytes || 0, identities: mac.tools?.identities || [], rosetta: !!mac.tools?.rosettaSession, missing: mac.tools ? report(mac.tools) : [], presence };
  }
  describeRun(run) { const { excerpt, agreed, resume, restart, ...rest } = run; return { ...rest, canFix: run.state === 'failed' && !!(excerpt || run.error) }; }
  async view(root = '') {
    const mac = this.data.macs.find((item) => item.id === this.data.selected);
    await this.survey();
    let project = null;
    if (root && mac) {
      try {
        const own = this.project(root), list = await this.look(own), { offered, choice } = this.selection(own, list);
        let command = '';
        if (choice) { try { command = makePlan(list.view, choice, this.options_(own, choice)).command; } catch { /* explained when it is started */ } }
        const { signing, identity, team, commands, ignore } = own.saved;
        project = { root: own.root, name: path.basename(own.root), choice, choices: offered, command, customized: !!commands[choice], signing, identity, team, problem: list.problem, askIgnore: ignore === 'ask', allowed: this.data.approvals.some((item) => item.project === own.key) };
      } catch (error) { project = { root, name: path.basename(root), choice: '', choices: [], command: '', problem: describe(error) }; }
    }
    return {
      links: this.cards().map(({ kind, speed }) => ({ kind, speed })), macs: this.data.macs.map((item) => this.describeMac(item)), selected: this.data.selected, settings: { ...this.data.settings }, project,
      runs: [...this.data.runs].reverse().map((run) => this.describeRun(run)), questions: [...this.waiting.values()].map((item) => item.question), now: this.now(),
    };
  }
  repair(runId) { const run = this.run(runId); return { error: run.error || run.message || '', excerpt: run.excerpt || '', label: run.label, command: '' }; }

  close() {
    if (this.changed) clearTimeout(this.changed);
    this.stopPairing(); this.stopSharing();
    for (const build of this.builds.values()) build.detach();
    this.save(); this.closed = true;
    this.link.stopAll?.();
  }
}

class MacBuildManager {
  constructor({ directory, options = {} }) {
    this.directory = directory; this.options = options; this.workshops = new Map(); this.timer = null;
  }
  user(owner) {
    const key = safeKey(owner);
    if (!this.workshops.has(key)) this.workshops.set(key, new Workshop({ directory: path.join(this.directory, key), owner: String(owner), options: this.options }));
    return this.workshops.get(key);
  }
  // Builds left running on a Mac are followed again as soon as Zaalis starts.
  resume() {
    let names = [];
    try { names = fs.readdirSync(this.directory); } catch { /* never used */ }
    for (const name of names) {
      try {
        const saved = readJson(path.join(this.directory, name, 'state.json'), null);
        if (saved?.owner && ((saved.runs || []).some((run) => !OVER.has(run.state)) || saved.stops?.length)) this.user(saved.owner);
      } catch (error) { console.error('[mac] état illisible :', error.message); }
    }
    if (!this.timer) { this.timer = setInterval(() => this.tick(), TICK); this.timer.unref(); }
    this.tick();
  }
  tick() { for (const workshop of this.workshops.values()) workshop.tick().catch((error) => console.error('[mac]', error.message)); }
  shutdown() { if (this.timer) clearInterval(this.timer); this.timer = null; for (const workshop of this.workshops.values()) workshop.close(); }
}

module.exports = { MacBuildManager, Workshop, projectKey, visible, CALM, TICK, OVER };
