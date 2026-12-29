'use strict';

// Which link leads to the Mac: the cable, then Ethernet, then Wi-Fi.
const test = require('node:test');
const assert = require('node:assert/strict');
const links = require('../src/mac-build/links');
const { Presence } = require('../src/mac-build/presence');

const card = (address) => ({ family: 'IPv4', internal: false, address });

test('a USB4 card named « Ethernet 3 » is a cable, and virtual cards are left out', async () => {
  const interfaces = { 'Wi-Fi': [card('192.168.1.39')], 'Ethernet 3': [card('169.254.125.166')], 'Ethernet 2': [card('192.168.56.1')], Ethernet: [card('192.168.1.12')] };
  await links.refresh({ interfaces, ask: async () => new Map([
    ['Ethernet 3', { description: 'USB4(TM) P2P Network Adapter', speed: '20 Gbps' }],
    ['Ethernet 2', { description: 'VirtualBox Host-Only Ethernet Adapter', speed: '1 Gbps' }],
    ['Ethernet', { description: 'Realtek PCIe GbE Family Controller', speed: '1 Gbps' }],
  ]) });
  assert.deepEqual(links.cards(interfaces).map((item) => [item.name, item.kind]), [['Ethernet 3', 'cable'], ['Ethernet', 'ethernet'], ['Wi-Fi', 'wifi']]);
  assert.equal(links.kindOf('bridge0', 'Thunderbolt Bridge'), 'cable');
  assert.equal(links.kindOf('lo'), '');
});

// The Mac answers on both of its addresses; the cable is the one to use.
function presence({ plugged = ['cable', 'wifi'], answers = ['192.168.1.20', '169.254.9.9'] } = {}) {
  const kinds = { '192.168.1.20': 'wifi', '169.254.9.9': 'cable' };
  const moved = [], clock = { now: 1_000_000 }, here = { list: plugged };
  const mac = { id: 'm', address: '192.168.1.20', host: 'Mac.local', user: 'a', port: 22 };
  const subject = new Presence({
    mac, now: () => clock.now, onChange: () => {}, onTools: () => {}, onMoved: (address) => moved.push(address),
    link: { run: async () => ({ stdout: Buffer.from('system=Darwin\ncpu=arm64\n') }) },
    knock: async (address) => (answers.includes(address) ? 'open' : 'away'),
    lookup: async () => [],
    browse: async () => ({ machines: [{ host: 'mac.local', addresses: ['192.168.1.20', '169.254.9.9'] }, { host: 'other.local', addresses: ['10.0.0.9'] }], addresses: [] }),
    cards: () => here.list.map((kind) => ({ kind, address: kind })),
    road: (address) => (kinds[address] ? { kind: kinds[address] } : null),
  });
  return { subject, mac, moved, clock, here, answers };
}

test('the cable is taken over Wi-Fi as soon as it leads to the Mac', async () => {
  const { subject, mac, moved } = presence();
  await subject.tick();
  assert.equal(mac.address, '169.254.9.9');
  assert.deepEqual(moved, ['169.254.9.9']);
  assert.equal(subject.ready, true);
});

test('plugging the cable is noticed at once, pulling it goes back to Wi-Fi', async () => {
  const world = presence({ plugged: ['wifi'], answers: ['192.168.1.20'] });
  const { subject, mac, clock, here, answers } = world;
  await subject.tick();
  assert.equal(mac.address, '192.168.1.20');
  here.list = ['cable', 'wifi']; answers.push('169.254.9.9'); clock.now += 5000; // before the next ordinary check
  await subject.tick();
  assert.equal(mac.address, '169.254.9.9');
  here.list = ['wifi']; answers.splice(answers.indexOf('169.254.9.9'), 1); mac.host = 'Mac.local';
  subject.lookup = async () => ['192.168.1.20']; clock.now += 5000;
  await subject.tick();
  assert.equal(mac.address, '192.168.1.20');
  assert.equal(subject.ready, true);
});

test('with no better card plugged in, nothing is searched', async () => {
  const { subject, mac } = presence({ plugged: ['wifi'] });
  subject.browse = async () => { throw new Error('searched'); };
  await subject.tick();
  assert.equal(mac.address, '192.168.1.20');
  assert.equal(subject.ready, true);
});
