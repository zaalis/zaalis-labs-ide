// @ts-check
'use strict';

// Is the Mac there? A plain TCP connection every 15 seconds; a real SSH
// session only when it appears, to check its identity and its tools.

const net = require('node:net');
const dns = require('node:dns');
const { describe } = require('./errors');
const { parseProbe } = require('./toolchain');
const links = require('./links');

const EVERY = 15000;
// These need the user: asking the Mac again would change nothing.
const BLOCKED = new Set(['fingerprint_changed', 'key_refused', 'not_a_mac', 'ssh_missing']);
// While a slower link is used and a better one is plugged in, look again.
const BETTER = 60000;

// The card of this PC that reached an address: { kind, speed }, or nothing.
const roads = new Map();
function road(address) {
  const local = roads.get(address);
  return (local && links.cards().find((card) => card.address === local)) || null;
}

/** @returns {Promise<'open' | 'refused' | 'away'>} */
function knock(address, port, timeout = 2500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: address, port });
    const done = (answer) => { socket.destroy(); resolve(answer); };
    socket.setTimeout(timeout, () => done('away'));
    socket.once('connect', () => { roads.set(address, String(socket.localAddress || '').replace(/^::ffff:/, '')); done('open'); });
    socket.once('error', (error) => done(/** @type {any} */ (error).code === 'ECONNREFUSED' ? 'refused' : 'away'));
  });
}
async function lookup(host) {
  try { return (await dns.promises.lookup(host, { all: true })).map((item) => item.address); } catch { return []; }
}

class Presence {
  /**
   * @param {{ link: any, mac: any, onChange: (state: any) => void, onMoved: (address: string) => void, onTools: (tools: any) => void,
   *   knock?: typeof knock, lookup?: typeof lookup, browse?: (options: any) => Promise<any>, every?: number, now?: () => number,
   *   cards?: () => Array<{ kind: string, address: string }>, road?: (address: string) => ({ kind: string } | null) }} options
   */
  constructor({ link, mac, onChange, onMoved, onTools, knock: tryPort = knock, lookup: resolve = lookup, browse = require('./mdns').browse, every = EVERY, now = Date.now, cards = () => [], road: roadOf = road }) {
    this.link = link; this.mac = mac; this.onChange = onChange; this.onMoved = onMoved; this.onTools = onTools;
    this.knock = tryPort; this.lookup = resolve; this.browse = browse; this.every = every; this.now = now;
    this.cards = cards; this.road = roadOf; this.plugged = null; this.preferred = 0;
    this.state = { status: 'unknown', code: '', message: '', fix: '', since: now() };
    this.failures = 0; this.next = 0; this.checking = null; this.verified = false; this.searched = 0;
    // Addresses where a machine showed another key: never connected to again.
    this.impostors = new Set();
  }
  get ready() { return this.state.status === 'ready'; }

  set(status, error = null) {
    const { code = '', message = '', fix = '' } = error ? describe(error) : {};
    if (this.state.status === status && this.state.code === code) return;
    this.state = { status, code, message, fix, since: this.now() };
    this.onChange(this.state);
  }

  // Called often; does something only when it is time. After several failures
  // the Mac is probably off for a while: the checks are spaced out.
  tick({ woke = false } = {}) {
    // A cable was plugged or pulled, the Wi-Fi changed: look at once.
    const plugged = this.cards().map((card) => card.address).sort().join(' ');
    const changed = this.plugged !== null && plugged !== this.plugged;
    this.plugged = plugged;
    if (woke || changed) this.reset();
    if (this.checking || this.now() < this.next || (this.state.status === 'blocked' && !this.impostors.size)) return this.checking || Promise.resolve();
    return this.check();
  }
  reset() { this.failures = 0; this.next = 0; this.searched = 0; this.preferred = 0; }
  // Asked by the user, or after a new association: forget what blocked us.
  retry() { this.reset(); this.verified = false; this.impostors.clear(); return this.checking || this.check(); }

  check() {
    this.checking = this.look().catch((error) => { this.set('absent', error); }).finally(() => {
      this.checking = null;
      const slow = this.failures >= 10 ? 4 : this.failures >= 4 ? 2 : 1;
      this.next = this.now() + this.every * slow;
    });
    return this.checking;
  }

  async look() {
    const { MacError } = require('./errors');
    const port = this.mac.port || 22;
    let answer = this.impostors.has(this.mac.address) ? 'impostor' : await this.knock(this.mac.address, port);
    if (answer !== 'open') {
      const found = await this.find(port);
      if (found) { this.mac.address = found; this.onMoved(found); answer = 'open'; }
    }
    if (answer === 'open' && await this.prefer(port)) this.verified = false;
    if (answer === 'impostor') { this.failures++; return; }
    if (answer !== 'open') {
      this.failures++;
      this.verified = false;
      this.set('absent', new MacError(answer === 'refused' ? 'login_disabled' : 'unreachable'));
      return;
    }
    this.failures = 0;
    if (this.verified) return;
    // The host key is compared by ssh here: another machine at this address,
    // or an impostor, is never sent anything.
    try {
      const tools = parseProbe((await this.link.run(this.mac, 'probe', [], { timeout: 60000 })).stdout.toString());
      if (!tools.mac) throw new MacError('not_a_mac');
      this.verified = true;
      this.onTools(tools);
      this.set('ready');
    } catch (error) {
      if (error.code === 'fingerprint_changed') {
        // The box may have given the old address to another machine: only
        // the name of the Mac can tell. Its own key is still required there.
        this.impostors.add(this.mac.address);
        const elsewhere = await this.find(port);
        if (elsewhere) { this.mac.address = elsewhere; this.onMoved(elsewhere); await this.look(); return; }
      }
      if (BLOCKED.has(error.code)) this.set('blocked', error);
      else { this.failures++; this.set('absent', error); }
    }
  }

  // The Mac answers, but a better link may lead to it: the cable before the
  // Ethernet network, before Wi-Fi. True when the address was changed; the
  // Mac's own key is required there as anywhere.
  async prefer(port) {
    if (!this.mac.host) return false;
    const used = this.road(this.mac.address);
    if (!used || !this.cards().some((card) => links.rank(card.kind) < links.rank(used.kind))) return false;
    if (this.preferred && this.now() - this.preferred < BETTER) return false;
    this.preferred = this.now();
    let machines = [];
    try { machines = (await this.browse({ wait: 1500 })).machines || []; } catch { return false; }
    const host = this.mac.host.toLowerCase();
    const addresses = machines.filter((item) => String(item.host).toLowerCase() === host).flatMap((item) => item.addresses)
      .filter((address) => address !== this.mac.address && !this.impostors.has(address));
    const open = [];
    await Promise.all(addresses.map(async (address) => { if (await this.knock(address, port) === 'open') open.push(address); }));
    const score = (address) => links.rank(this.road(address)?.kind);
    const [best] = open.sort((a, b) => score(a) - score(b));
    if (!best || score(best) >= links.rank(used.kind)) return false;
    this.mac.address = best;
    this.onMoved(best);
    return true;
  }

  // Its address changed: ask for its local name, then listen for Bonjour,
  // which also answers on a Thunderbolt network without any router.
  async find(port) {
    if (!this.mac.host) return '';
    const tried = new Set([this.mac.address, ...this.impostors]);
    const first = async (addresses) => {
      for (const address of addresses) {
        if (!address || tried.has(address)) continue;
        tried.add(address);
        if (await this.knock(address, port) === 'open') return address;
      }
      return '';
    };
    const named = await first(await this.lookup(this.mac.host));
    if (named) return named;
    if (this.now() - this.searched < this.every * 2) return '';
    this.searched = this.now();
    try {
      return await first((await this.browse({ wait: 1500, host: this.mac.host })).addresses);
    } catch { return ''; }
  }
}

module.exports = { Presence, knock, road, EVERY };
