// @ts-check
'use strict';

// Finds Macs on the local network (Bonjour), without asking the user for a
// name or an address. macOS announces `_ssh._tcp` by itself as soon as
// « Session à distance » is on; the Zaalis assistant announces
// `_zaalis-mac._tcp`.
//
// The question leaves from an ordinary port: responders then answer directly
// to it (RFC 6762, 6.7), so nothing has to share port 5353 with Windows.

const dgram = require('node:dgram');
const os = require('node:os');

const GROUP = '224.0.0.251', PORT = 5353;
const SSH = '_ssh._tcp.local', ASSISTANT = '_zaalis-mac._tcp.local';
const A = 1, PTR = 12, TXT = 16, AAAA = 28, SRV = 33;

function question(names) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(names.length, 4);
  const parts = names.map(({ name, type }) => {
    const labels = splitName(name).map((label) => { const text = Buffer.from(label, 'utf8'); return Buffer.concat([Buffer.from([text.length]), text]); });
    const tail = Buffer.alloc(5);
    tail.writeUInt16BE(type, 1);
    tail.writeUInt16BE(0x8001, 3); // class IN, answer me directly
    return Buffer.concat([...labels, tail]);
  });
  return Buffer.concat([header, ...parts]);
}
// An instance name may contain dots ("Mac de J. Dupont"): they are escaped.
const splitName = (name) => String(name).match(/(?:\\.|[^.\\])+/g)?.map((label) => label.replace(/\\(.)/g, '$1')) || [];

function readName(packet, at) {
  const labels = []; let next = -1, jumps = 0;
  for (;;) {
    const size = packet[at];
    if (size === undefined) throw new Error('paquet tronqué');
    if (size === 0) { at++; break; }
    if ((size & 0xc0) === 0xc0) {
      if (++jumps > 20) throw new Error('boucle de noms');
      if (next < 0) next = at + 2;
      at = packet.readUInt16BE(at) & 0x3fff;
      continue;
    }
    if (size > 63 || at + 1 + size > packet.length) throw new Error('étiquette invalide');
    labels.push(packet.toString('utf8', at + 1, at + 1 + size).replace(/[.\\]/g, '\\$&'));
    at += 1 + size;
  }
  return { name: labels.join('.'), at: next < 0 ? at : next };
}

function records(packet) {
  if (packet.length < 12 || !(packet[2] & 0x80)) return [];
  const questions = packet.readUInt16BE(4), total = packet.readUInt16BE(6) + packet.readUInt16BE(8) + packet.readUInt16BE(10);
  let at = 12; const found = [];
  for (let i = 0; i < questions; i++) at = readName(packet, at).at + 4;
  for (let i = 0; i < total && at < packet.length; i++) {
    const owner = readName(packet, at); at = owner.at;
    const type = packet.readUInt16BE(at), size = packet.readUInt16BE(at + 8), data = at + 10;
    at = data + size;
    if (at > packet.length) break;
    if (type === PTR) found.push({ type, name: owner.name, value: readName(packet, data).name });
    else if (type === SRV) found.push({ type, name: owner.name, port: packet.readUInt16BE(data + 4), value: readName(packet, data + 6).name });
    else if (type === A && size === 4) found.push({ type, name: owner.name, value: [...packet.subarray(data, data + 4)].join('.') });
    else if (type === TXT) {
      const texts = {};
      for (let p = data; p < data + size;) { const length = packet[p]; const [key, ...rest] = packet.toString('utf8', p + 1, p + 1 + length).split('='); if (key) texts[key] = rest.join('='); p += 1 + length; }
      found.push({ type, name: owner.name, texts });
    }
  }
  return found;
}

const lower = (value) => String(value).toLowerCase();
// Joins the records into machines: service → host and port → address.
function machines(all) {
  const list = new Map();
  for (const service of [SSH, ASSISTANT]) {
    for (const ptr of all.filter((r) => r.type === PTR && lower(r.name) === service)) {
      const srv = all.find((r) => r.type === SRV && lower(r.name) === lower(ptr.value));
      if (!srv) continue;
      const host = srv.value;
      const addresses = [...new Set(all.filter((r) => r.type === A && lower(r.name) === lower(host)).map((r) => r.value).concat(srv.from ? [srv.from] : []))];
      const entry = list.get(lower(host)) || { host, name: '', addresses: [], sshPort: 0, assistantPort: 0, texts: {} };
      entry.name = entry.name || splitName(ptr.value)[0] || host;
      entry.addresses = [...new Set([...entry.addresses, ...addresses])];
      if (service === SSH) entry.sshPort = srv.port;
      else { entry.assistantPort = srv.port; entry.texts = all.find((r) => r.type === TXT && lower(r.name) === lower(ptr.value))?.texts || {}; }
      list.set(lower(host), entry);
    }
  }
  return [...list.values()];
}

function localAddresses() {
  return Object.values(os.networkInterfaces()).flat().filter((item) => item && item.family === 'IPv4' && !item.internal).map((item) => /** @type {any} */ (item).address);
}

/**
 * Asks the network and gathers the answers for `wait` milliseconds. `host`:
 * also asks for the address of that machine, and stops once it is known.
 * @param {{ wait?: number, host?: string, addresses?: string[], group?: string, port?: number }} [options]
 */
function browse({ wait = 2500, host = '', addresses = localAddresses(), group = GROUP, port = PORT } = {}) {
  const names = [{ name: SSH, type: PTR }, { name: ASSISTANT, type: PTR }, ...(host ? [{ name: host, type: A }] : [])];
  const packet = question(names), all = [], sockets = [];
  return new Promise((resolve) => {
    let timer = null;
    const finish = () => { if (timer) clearTimeout(timer); timer = null; for (const socket of sockets) { try { socket.close(); } catch { /* already closed */ } } sockets.length = 0; resolve({ machines: machines(all), addresses: hostAddresses(all, host) }); };
    timer = setTimeout(finish, wait);
    // One socket for each network card: Wi-Fi, Ethernet, Thunderbolt bridge.
    for (const address of addresses) {
      const socket = dgram.createSocket({ type: 'udp4' });
      sockets.push(socket);
      socket.on('error', () => { /* this card has no multicast: the others answer */ });
      socket.on('message', (message, from) => {
        let found;
        try { found = records(message); } catch { return; }
        for (const record of found) all.push(record.type === SRV ? { ...record, from: from.address } : record);
        // An answer may name a machine without its address: ask for it.
        const missing = found.filter((r) => r.type === PTR).map((r) => r.value).filter((name) => !all.some((r) => r.type === SRV && lower(r.name) === lower(name)));
        if (missing.length) socket.send(question(missing.slice(0, 20).map((name) => ({ name, type: SRV }))), port, group, () => {});
        if (host && timer && hostAddresses(all, host).length) finish();
      });
      socket.bind(0, address, () => {
        try { socket.setMulticastTTL(255); if (address !== '127.0.0.1') socket.setMulticastInterface(address); } catch { /* the default card is used */ }
        const ask = () => { if (sockets.includes(socket)) socket.send(packet, port, group, () => {}); };
        ask(); setTimeout(ask, Math.min(800, wait / 3)).unref();
      });
    }
  });
}
const hostAddresses = (all, host) => (host ? [...new Set(all.filter((r) => r.type === A && lower(r.name) === lower(host)).map((r) => r.value))] : []);

module.exports = { browse, records, question, machines, localAddresses, SSH, ASSISTANT, types: { A, PTR, SRV, TXT, AAAA } };
