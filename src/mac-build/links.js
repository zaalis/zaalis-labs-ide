// @ts-check
'use strict';

// The network links of this PC, and which one to reach the Mac by. A cable
// between the two computers (USB4 or Thunderbolt, seen by the system as a
// network card) comes first, then an Ethernet cable, then Wi-Fi.
//
// Windows names a card « Ethernet 3 » whatever it is: only its description
// (« USB4(TM) P2P Network Adapter ») tells a cable apart, so it is asked too.

const os = require('node:os');
const { execFile } = require('node:child_process');

const RANK = { cable: 0, ethernet: 1, wifi: 2, other: 3 };
const VIRTUAL = /virtualbox|vmware|vethernet|hyper-v|host-only|virtual|loopback|wsl|tailscale|zerotier|wireguard|vpn|\btap\b|\btun\b|^(lo|utun|awdl|llw|docker|veth|virbr|br-)\d*/i;

function kindOf(name, description = '') {
  const all = `${name} ${description}`;
  if (VIRTUAL.test(name) || VIRTUAL.test(description)) return '';
  // USB4/Thunderbolt networking, and the network a USB cable makes by itself.
  if (/thunderbolt|usb4|usbnet|p2p network|apple mobile device/i.test(all)) return 'cable';
  if (/wi-?fi|wlan|^wl|sans fil|wireless|802\.11/i.test(all)) return 'wifi';
  if (/ethernet|^eth|^en\d|gbe|realtek pcie|local area|réseau local/i.test(all)) return 'ethernet';
  return 'other';
}

// What Windows says of each card, asked again only when the cards change.
let details = new Map(), asked = '', asking = null;
const signature = (interfaces = os.networkInterfaces()) => Object.entries(interfaces)
  .flatMap(([name, list]) => (list || []).filter((item) => item.family === 'IPv4' && !item.internal).map((item) => `${name}=${item.address}`))
  .sort().join(' ');
function query() {
  const script = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-NetAdapter | ForEach-Object { [pscustomobject]@{ name = $_.Name; description = $_.InterfaceDescription; speed = [string]$_.LinkSpeed } } | ConvertTo-Json -Compress';
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15000, encoding: 'utf8' }, (error, stdout) => {
      try {
        const value = JSON.parse(String(stdout).trim());
        resolve(new Map((Array.isArray(value) ? value : [value]).map((item) => [item.name, item])));
      } catch { resolve(null); }
    });
  });
}
async function refresh({ interfaces = os.networkInterfaces(), ask = process.platform === 'win32' ? query : null } = {}) {
  const now = signature(interfaces);
  if (!ask || now === asked) return;
  // A failure is not asked again until the cards change.
  if (!asking) asking = ask().then((found) => { if (found) details = found; asked = now; }).finally(() => { asking = null; });
  await asking;
}

/** The cards that can reach a Mac, the preferred one first. */
function cards(interfaces = os.networkInterfaces()) {
  const list = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    const info = details.get(name) || {};
    const kind = kindOf(name, info.description);
    if (!kind) continue;
    for (const item of addresses || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      list.push({ name, kind, address: item.address, speed: String(info.speed || '') });
    }
  }
  return list.sort((a, b) => RANK[a.kind] - RANK[b.kind]);
}

const rank = (kind) => RANK[kind] ?? RANK.other;

module.exports = { kindOf, cards, refresh, signature, rank, RANK };
