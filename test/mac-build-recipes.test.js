'use strict';
// How each kind of project is recognised, and the exact command it gives.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Project, detect, choices, preferred, plan, quote, readConfig } = require('../src/mac-build/recipes');
const { parseProbe } = require('../src/mac-build/toolchain');
const { fakeMac, posix } = require('./helpers/fake-mac');
const { Build } = require('../src/mac-build/builder');
const { ProjectFiles } = require('../src/mac-build/project-files');

const project = (files) => new Project(Object.keys(files), (name) => files[name]);
const json = JSON.stringify;
const tools = (cpu, more = '') => parseProbe(`system=Darwin\ncpu=${cpu}\ndeveloper=/x\nxcode=16.4\nios_sdk=18.5\nnode=v22\ncargo=cargo 1.9\nrustup=1\nrust_targets=\npods=1\nflutter=1\n${more}`);
const PBX = 'SDKROOT = iphoneos; TARGETED_DEVICE_FAMILY = "1,2"; SUPPORTED_PLATFORMS = "macosx iphoneos";';
const SAMPLES = {
  config: { 'zaalis.build.json': json({ command: 'make dmg', artifacts: ['out/**/*.dmg'], env: { MODE: "l'été" } }), Makefile: 'dmg:\n\t./x.sh', 'x.sh': 'echo' },
  script: { 'native/build_macos_dmg.sh': 'cargo build\nnode "$ROOT/native/icons.js"\nsh "$ROOT/native/make.sh"', 'native/make.sh': 'x', 'native/icons.js': 'x', 'src/app.js': 'x', 'package.json': json({ scripts: { postinstall: 'node tools/patch.js' } }), 'tools/patch.js': 'require("./lib")', 'tools/lib.js': '' },
  'npm-script': { 'package.json': json({ scripts: { 'build:mac': 'node make.js' } }), 'make.js': '' },
  tauri: { 'src-tauri/tauri.conf.json': '{}', 'src-tauri/Cargo.toml': '', 'package.json': json({ devDependencies: { '@tauri-apps/cli': '2' } }), 'pnpm-lock.yaml': '' },
  electron: { 'package.json': json({ devDependencies: { 'electron-builder': '25' }, scripts: { build: 'vite build' }, build: { appId: 'a' } }) },
  flutter: { 'pubspec.yaml': 'name: a\nflutter:\n  x: 1\n', 'ios/Podfile': '', 'macos/Podfile': '' },
  'react-native': { 'package.json': json({ dependencies: { 'react-native': '0.80' } }), 'ios/Podfile': '', 'ios/Mon App.xcodeproj/project.pbxproj': PBX },
  xcode: { "L'app.xcodeproj/project.pbxproj": PBX, "L'app.xcodeproj/project.xcworkspace/contents.xcworkspacedata": '' },
  cargo: { 'Cargo.toml': '[package]\nname = "outil"\nversion = "1"\n', 'src/main.rs': '' },
};

for (const [kind, files] of Object.entries(SAMPLES)) {
  test(`recipe ${kind}: every choice gives a valid script`, () => {
    const found = detect(project(files));
    assert.equal(found[0]?.id, kind);
    const list = choices(found, tools('arm64'));
    assert.ok(list.length && list.every((item) => item.available), json(list));
    for (const item of list) for (const signing of item.signable ? ['none', 'development', 'store'] : ['none']) {
      const made = plan(project(files), item.id, { signing, identity: signing === 'none' ? '-' : 'Apple Development: X (ABCDE12345)', team: signing === 'none' ? '' : 'ABCDE12345', tools: tools('arm64') });
      if (posix) assert.equal(spawnSync(process.env.ZAALIS_TEST_BASH || 'bash', ['-n'], { input: made.script, encoding: 'utf8' }).stderr, '', made.script);
      assert.match(made.digest, /^[0-9a-f]{64}$/);
      assert.match(made.artifacts, /made\t-/);
    }
  });
}

test('the commands say what they should', () => {
  const command = (kind, choice, options) => plan(project(SAMPLES[kind]), choice, options).command;
  assert.equal(command('config', 'config:config-0'), "export MODE='l'\\''été'\nmake dmg");
  assert.equal(command('tauri', 'tauri:dmg-universal'), 'npx --yes pnpm install\nif command -v rustup >/dev/null 2>&1; then rustup target add aarch64-apple-darwin x86_64-apple-darwin || exit 1; fi\nexport CI=true\nnpx tauri build --target universal-apple-darwin');
  assert.equal(command('electron', 'electron:dmg-both'), 'npm install --no-audit --no-fund\nnpm run build\nexport CSC_IDENTITY_AUTO_DISCOVERY=false\nnpx electron-builder --mac dmg --arm64 --x64 --publish never');
  assert.match(command('xcode', 'xcode:dmg-x64'), /^xcodebuild -project 'L'\\''app\.xcodeproj' -scheme 'L'\\''app' .*ARCHS=x86_64 .*CODE_SIGNING_ALLOWED=NO/);
  assert.match(command('xcode', 'xcode:ipa'), /CODE_SIGNING_ALLOWED=NO[\s\S]*Payload/);
  assert.match(command('react-native', 'react-native:ipa'), /pod install[\s\S]*-workspace 'ios\/Mon App\.xcworkspace'/);
  assert.match(command('cargo', 'cargo:bin-universal'), /lipo -create target\/aarch64-apple-darwin\/release\/outil target\/x86_64-apple-darwin\/release\/outil/);
  const signed = (xcode, signing = 'development') => command('xcode', 'xcode:ipa', { signing, team: 'ABCDE12345', identity: 'x', tools: { ...tools('arm64'), xcode } });
  assert.match(signed('16.4'), /<string>debugging</); assert.match(signed('15.2'), /<string>development</);
  assert.match(signed('16.4', 'store'), /<string>app-store-connect</); assert.match(signed('15.2', 'store'), /<string>app-store</);
  assert.throws(() => command('xcode', 'xcode:ipa', { signing: 'development', team: "A'; rm -rf ~" }), { code: 'no_team' });
  assert.equal(command('cargo', 'cargo:bin-arm64', { command: 'cargo build\r\n' }), 'cargo build');
  assert.throws(() => command('cargo', 'nope:x'), { code: 'no_recipe' });
});

test('an impossible target is not offered, and says why', () => {
  const files = project(SAMPLES.xcode), found = detect(files);
  const noXcode = choices(found, { ...tools('x86_64'), xcode: '' });
  assert.ok(noXcode.every((item) => !item.available && /Xcode/.test(item.reason) && item.fix));
  assert.equal(choices(found, { ...tools('arm64'), iosSdk: '' }).find((item) => item.platform === 'ios').code, 'ios_sdk_missing');
  const cargo = detect(project(SAMPLES.cargo)), fixed = { ...tools('x86_64'), rustup: false, rustTargets: ['x86_64-apple-darwin'] };
  assert.deepEqual(choices(cargo, fixed).map((item) => item.available), [false, true, false]);
  assert.equal(preferred(choices(cargo, tools('x86_64')), tools('x86_64')), 'cargo:bin-x64');
  assert.equal(preferred(choices(cargo, tools('arm64')), tools('arm64')), 'cargo:bin-arm64');
});

test('the agreement covers the command and the scripts, not the sources', () => {
  const files = { ...SAMPLES.script }, digest = (changes) => plan(project({ ...files, ...changes }), 'script:dmg').digest, first = digest({});
  const covered = Object.keys(plan(project(files), 'script:dmg').covered);
  assert.deepEqual(covered, ['commande', 'native/build_macos_dmg.sh', 'native/icons.js', 'native/make.sh', 'tools/lib.js', 'tools/patch.js', 'package.json']);
  assert.equal(digest({ 'src/app.js': 'autre' }), first);
  assert.equal(digest({ 'native/make.sh': 'x' }), first);
  assert.equal(digest({ 'package.json': json({ version: '2', scripts: { postinstall: 'node tools/patch.js', test: 'x' } }) }), first, 'another version is not another command');
  for (const change of [{ 'native/make.sh': 'y' }, { 'tools/lib.js': 'evil()' }, { 'native/icons.js': 'evil()' }, { 'package.json': json({ scripts: { postinstall: 'curl evil' } }) }]) assert.notEqual(digest(change), first, json(change));
  const config = (text) => plan(project({ ...SAMPLES.config, 'zaalis.build.json': text }), 'config:config-0').digest;
  assert.notEqual(config(json({ command: 'make dmg', artifacts: ['b'] })), config(json({ command: 'make dmg', artifacts: ['a'] })));
});

test('zaalis.build.json is checked', () => {
  for (const bad of ['{', '[]', '{}', json({ command: '' }), json({ command: 'x', artifacts: ['../x'] }), json({ command: 'x', artifacts: ['/etc/x'] }), json({ command: 'x', artifacts: ['a\tb'] }), json({ command: 'x', env: { 'A B': '1' } }), json({ command: 'x', env: { A: 'a\nb' } })]) assert.throws(() => readConfig(bad), { code: 'bad_config' }, bad);
  assert.equal(readConfig(json({ builds: [{ command: 'a' }, { name: 'iPhone', platform: 'ios', command: 'b' }] })).length, 2);
  assert.throws(() => quote('a\nb'), { code: 'bad_config' });
});

test('an Xcode project becomes a .dmg, an .ipa with Payload, and a signed build', { skip: posix ? false : 'POSIX' }, async () => {
  const mac = fakeMac(), root = path.join(mac.root, 'app');
  try {
    for (const [name, text] of Object.entries(SAMPLES.xcode)) { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
    mac.write('xcodebuild.sh', `case "$*" in *exportArchive*) for last; do prev="$cur"; cur="$last"; case "$prev" in -exportPath) out="$last";; esac; done; mkdir -p "$out"; echo ipa > "$out/L'app.ipa";;
      *iphoneos*) d=DerivedData/Build/Products/Release-iphoneos;; *) d=DerivedData/Build/Products/Release;; esac; [ -n "\${d:-}" ] && mkdir -p "$d/L'app.app" && echo x > "$d/L'app.app/x"; true`);
    const files = new ProjectFiles(root, { scratch: path.join(mac.data, 's') });
    let run = 0;
    const build = async (choice, options) => {
      const made = plan(project(SAMPLES.xcode), choice, options); let log = '';
      const result = await new Build({ link: mac.link, mac: mac.record, key: 'app-1', id: `r${++run}`, root, limit: 30, onLog: (text) => { log += text; }, plan: async () => ({ snapshot: await files.snapshot(), plan: made }) }).run();
      return { ...result, log };
    };
    const dmg = await build('xcode:dmg-arm64');
    assert.deepEqual(dmg.files?.map((file) => file.name), ["L'app.dmg"], json(dmg));
    assert.ok(mac.calls().some((line) => /codesign .*--sign - /.test(line)));
    if (spawnSync('zip', ['-v']).status === 0) {
      const ipa = await build('xcode:ipa');
      assert.deepEqual(ipa.files?.map((file) => file.name), ["L'app.ipa"], json(ipa));
      assert.match(fs.readFileSync(path.join(ipa.output, "L'app.ipa")).toString('latin1'), /Payload\/L'app\.app/);
    }
    assert.deepEqual((await build('xcode:ipa', { signing: 'development', team: 'ABCDE12345', identity: 'x', tools: tools('arm64') })).files?.map((file) => file.name), ["L'app.ipa"]);
    // Told before the build: no certificate, then a keychain closed to SSH.
    const signed = { signing: 'development', team: 'ABCDE12345', identity: 'Apple Development: X' }, builds = () => mac.calls().filter((line) => /^xcodebuild/.test(line)).length, before = builds();
    assert.equal((await build('xcode:dmg-arm64', signed)).code, 'no_identity');
    mac.write('identities', `  1) ${'A'.repeat(40)} "Apple Development: X"\n     1 valid identities found\n`);
    mac.write('keychain-locked', '');
    assert.equal((await build('xcode:dmg-arm64', signed)).code, 'keychain_locked');
    assert.equal((await build('xcode:ipa', { ...signed, tools: tools('arm64') })).code, 'keychain_locked');
    assert.equal(builds(), before, 'nothing was built for nothing');
  } finally { mac.dispose(); }
});
