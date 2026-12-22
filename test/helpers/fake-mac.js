'use strict';
// A pretend Mac for the tests: a home folder, imitated macOS programs and an
// ssh program that "connects" to it. ZAALIS_TEST_BASH may name another bash,
// for instance the 3.2 that macOS ships.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { SshLink } = require('../../src/mac-build/ssh');

const newHostKey = () => {
  const text = (value) => { const size = Buffer.alloc(4); size.writeUInt32BE(value.length); return Buffer.concat([size, value]); };
  return 'ssh-ed25519 ' + Buffer.concat([text(Buffer.from('ssh-ed25519')), text(crypto.randomBytes(32))]).toString('base64');
};

const PROGRAMS = {
  uname: 'case "${1:-}" in -m) cat "$FAKE_MAC/session";; *) echo Darwin;; esac',
  sysctl: 'case "$2" in hw.optional.arm64) [ "$(cat "$FAKE_MAC/cpu")" = arm64 ] && echo 1;; sysctl.proc_translated) [ "$(cat "$FAKE_MAC/cpu")" = arm64 ] && { [ "$(cat "$FAKE_MAC/session")" = x86_64 ] && echo 1 || echo 0; };; esac',
  arch: 'exit 0',
  sw_vers: 'echo 15.5',
  scutil: 'case "$2" in ComputerName) echo "MacBook de test";; *) echo MacBook-de-test;; esac',
  'xcode-select': 'cat "$FAKE_MAC/developer" 2>/dev/null',
  xcodebuild: 'case "$1" in -version) if [ -f "$FAKE_MAC/no-license" ]; then echo "You have not agreed to the Xcode license agreements." >&2; exit 69; fi; echo "Xcode 16.4"; echo "Build version 16F6";; -showsdks) echo "	iOS 18.5	-sdk iphoneos18.5";; *) echo "xcodebuild $*" >> "$FAKE_MAC/calls"; [ -f "$FAKE_MAC/xcodebuild.sh" ] && . "$FAKE_MAC/xcodebuild.sh";; esac',
  caffeinate: 'echo "caffeinate $*" >> "$FAKE_MAC/calls"; while [ "${1#-}" != "$1" ]; do shift; done; exec "$@"',
  // Enough of `ditto -c -k --keepParent`: a real archive that keeps the modes.
  ditto: 'for last; do :; done; n=$#; eval "src=\\${$((n-1))}"; tar -cf "$last" -C "$(dirname "$src")" "$(basename "$src")"',
  security: 'case "$*" in *find-identity*) cat "$FAKE_MAC/identities" 2>/dev/null;; esac',
  // The ad hoc signature « - » never opens the keychain.
  codesign: 'echo "codesign $*" >> "$FAKE_MAC/calls"; case " $* " in *" - "*) exit 0;; esac; if [ -f "$FAKE_MAC/keychain-locked" ]; then echo "probe: errSecInternalComponent" >&2; exit 1; fi',
  hdiutil: 'echo "hdiutil $*" >> "$FAKE_MAC/calls"; for last; do :; done; echo dmg > "$last"',
  cargo: 'case "$1" in -V) echo "cargo 1.90.0";; *) echo "cargo $*" >> "$FAKE_MAC/calls";; esac',
  rustup: 'case "$*" in *--installed*) cat "$FAKE_MAC/rust-targets";; *) echo "rustup $*" >> "$FAKE_MAC/calls";; esac',
  node: 'echo v22.0.0', npm: 'case "$1" in -v) echo 10.0.0;; *) echo "npm $*" >> "$FAKE_MAC/calls";; esac',
};

function fakeMac({ cpu = 'arm64', session = cpu, password = 'mot de passe', authorized = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis faux mac é-'));
  const mac = path.join(root, 'mac'), home = path.join(mac, 'home'), bin = path.join(mac, 'bin'), data = path.join(root, 'données du PC');
  for (const dir of [home, bin, data]) fs.mkdirSync(dir, { recursive: true });
  const bash = process.env.ZAALIS_TEST_BASH;
  for (const [name, body] of Object.entries(PROGRAMS)) fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  // macOS has the tar of BSD: ZAALIS_TEST_TAR=bsdtar tries it.
  if (process.env.ZAALIS_TEST_TAR) fs.writeFileSync(path.join(bin, 'tar'), `#!/bin/bash\nexec ${process.env.ZAALIS_TEST_TAR} "$@"\n`, { mode: 0o755 });
  const write = (name, value) => fs.writeFileSync(path.join(mac, name), value);
  write('cpu', cpu); write('session', session); write('developer', '/Applications/Xcode.app/Contents/Developer\n');
  write('rust-targets', cpu === 'arm64' ? 'aarch64-apple-darwin\n' : 'x86_64-apple-darwin\n');
  const config = { hostKey: newHostKey(), password };
  const set = (values) => { Object.assign(config, values); write('config.json', JSON.stringify(config)); };
  set({});
  const link = new SshLink({ directory: path.join(data, 'mac'), sshExe: [process.execPath, path.join(__dirname, '..', 'fixtures', 'fake-ssh.js')], env: { ...process.env, ZAALIS_FAKE_MAC: mac } });
  if (bash) link.bash = bash;
  const record = { id: 'm1', name: 'MacBook de test', host: 'MacBook-de-test.local', address: '192.168.1.40', user: 'marie', port: 22 };
  link.ensureKey();
  if (authorized) {
    fs.mkdirSync(path.join(home, '.ssh'));
    fs.writeFileSync(path.join(home, '.ssh', 'authorized_keys'), `restrict ${link.publicKey()} zaalis\n`);
    link.pin(record, config.hostKey);
  }
  return {
    root, home, bin, data, link, record, set, write, config,
    remove: (name) => fs.rmSync(path.join(mac, name), { force: true }),
    calls: () => { try { return fs.readFileSync(path.join(mac, 'calls'), 'utf8').trim().split('\n'); } catch { return []; } },
    connections: () => { try { return fs.readFileSync(path.join(mac, 'connections.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)); } catch { return []; } },
    program: (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 }),
    dispose: () => { link.stopAll(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); },
  };
}

module.exports = { fakeMac, newHostKey, posix: process.platform !== 'win32' };
