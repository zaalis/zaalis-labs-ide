// @ts-check
'use strict';

// What the Mac can do, from the answer of `agent.sh probe`.

const ARM = 'aarch64-apple-darwin', INTEL = 'x86_64-apple-darwin', IOS = 'aarch64-apple-ios';
const RUST_TARGETS = { arm64: ARM, x64: INTEL };

function parsePairs(text) {
  /** @type {Record<string, string>} */
  const values = {};
  for (const line of String(text).split('\n')) {
    const at = line.indexOf('=');
    if (at > 0 && /^\w+$/.test(line.slice(0, at))) values[line.slice(0, at)] = line.slice(at + 1).trim();
  }
  return values;
}

function parseProbe(text) {
  const v = parsePairs(text);
  const arch = v.cpu === 'arm64' ? 'arm64' : v.cpu === 'x86_64' ? 'x64' : v.cpu || '';
  const version = (value) => (/\d+(\.\d+)*/.exec(value || '') || [''])[0];
  return {
    mac: v.system === 'Darwin',
    arch,
    // The SSH session itself is translated: the machine is still Apple Silicon.
    rosettaSession: v.rosetta === '1' || (arch === 'arm64' && v.session === 'x86_64'),
    runsIntel: arch === 'x64' || v.runs_x64 === '1',
    macos: version(v.macos), name: v.name || v.host || '', host: v.host || '',
    freeBytes: (Number(v.free_kb) || 0) * 1024,
    commandLineTools: !!v.developer,
    xcode: version(v.xcode), xcodeLicense: v.xcode_license === '1', iosSdk: version(v.ios_sdk),
    node: version(v.node), npm: version(v.npm), pnpm: v.pnpm === '1', yarn: v.yarn === '1', bun: v.bun === '1',
    cargo: version(v.cargo), rustup: v.rustup === '1', rustTargets: (v.rust_targets || '').split(/\s+/).filter(Boolean),
    flutter: v.flutter === '1', pods: v.pods === '1',
    identities: (v.identities || '').split('|').map((item) => item.trim()).filter(Boolean),
  };
}

const chip = (arch) => (arch === 'arm64' ? 'Silicon' : arch === 'x64' ? 'Intel' : '');

// Compares "15.3" and "16": negative when a < b.
function compareVersions(a, b) {
  const left = String(a).split('.').map(Number), right = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) if ((left[i] || 0) !== (right[i] || 0)) return (left[i] || 0) - (right[i] || 0);
  return 0;
}

/**
 * Why this Mac cannot do it, or '' when it can. A Rust target rustup can add
 * is not an obstacle: the build adds it.
 * @param {ReturnType<typeof parseProbe>} tools
 * @param {{ needs?: string[], rustTargets?: string[] }} wanted
 */
function obstacle(tools, { needs = [], rustTargets = [] }) {
  for (const need of needs) {
    if (need === 'xcode' && tools.xcodeLicense) return 'xcode_license';
    if (need === 'xcode' && !tools.xcode) return 'xcode_missing';
    if (need === 'ios' && !tools.iosSdk) return 'ios_sdk_missing';
    if (need === 'tools' && !tools.commandLineTools) return 'tools_missing';
    if (need === 'node' && !tools.node) return 'node_missing';
    if (need === 'rust' && !tools.cargo) return 'rust_missing';
    if (need === 'flutter' && !tools.flutter) return 'flutter_missing';
    if (need === 'pods' && !tools.pods) return 'pods_missing';
  }
  if (rustTargets.some((target) => !tools.rustTargets.includes(target)) && !tools.rustup) return 'rust_target_missing';
  return '';
}

// What the user may want to know after the association.
function report(tools) {
  const { MESSAGES } = require('./errors');
  const missing = [];
  const add = (code) => missing.push({ code, message: MESSAGES[code][0], fix: MESSAGES[code][1] });
  if (!tools.commandLineTools) add('tools_missing');
  if (tools.xcodeLicense) add('xcode_license'); else if (!tools.xcode) add('xcode_missing');
  if (tools.xcode && !tools.iosSdk) add('ios_sdk_missing');
  if (!tools.node) add('node_missing');
  if (!tools.cargo) add('rust_missing');
  return missing;
}

module.exports = { parseProbe, parsePairs, obstacle, report, chip, compareVersions, RUST_TARGETS, IOS_TARGET: IOS };
