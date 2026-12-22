'use strict';
// On a real Mac only (ZAALIS_REAL_MAC=1), with « Session à distance » on: the
// machine is associated to itself by SSH, then really builds a macOS .dmg and
// an unsigned iOS .ipa with its own Xcode.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Workshop } = require('../src/mac-build/manager');
const skip = process.platform === 'darwin' && process.env.ZAALIS_REAL_MAC === '1' ? false : 'needs a real Mac (ZAALIS_REAL_MAC=1)';

// The smallest Xcode project: one application, one source file.
function xcodeProject(name, sdk) {
  const ids = ['project', 'target', 'group', 'products', 'source', 'build', 'product', 'phase', 'pc', 'pr', 'tc', 'tr'].reduce((all, key, index) => ({ ...all, [key]: String(index + 1).padStart(24, 'A') }), {});
  const settings = `{ SDKROOT = ${sdk}; PRODUCT_NAME = "${name}"; PRODUCT_BUNDLE_IDENTIFIER = local.zaalis.essai; GENERATE_INFOPLIST_FILE = YES; MARKETING_VERSION = 1.0; CURRENT_PROJECT_VERSION = 1; ${sdk === 'iphoneos' ? 'IPHONEOS_DEPLOYMENT_TARGET = 15.0; TARGETED_DEVICE_FAMILY = "1,2";' : 'MACOSX_DEPLOYMENT_TARGET = 11.0;'} }`;
  const configs = (list, debug, release) => `${ids[debug]} = { isa = XCBuildConfiguration; name = Debug; buildSettings = ${list}; };\n${ids[release]} = { isa = XCBuildConfiguration; name = Release; buildSettings = ${list}; };`;
  return `// !$*UTF8*$!\n{ archiveVersion = 1; classes = {}; objectVersion = 56; rootObject = ${ids.project}; objects = {
${ids.project} = { isa = PBXProject; buildConfigurationList = BBBBBBBBBBBBBBBBBBBBBB01; compatibilityVersion = "Xcode 14.0"; developmentRegion = fr; hasScannedForEncodings = 0; knownRegions = (fr, Base); mainGroup = ${ids.group}; productRefGroup = ${ids.products}; projectDirPath = ""; projectRoot = ""; targets = (${ids.target}); };
${ids.target} = { isa = PBXNativeTarget; name = Essai; productName = Essai; productType = "com.apple.product-type.application"; productReference = ${ids.product}; buildConfigurationList = BBBBBBBBBBBBBBBBBBBBBB02; buildPhases = (${ids.phase}); buildRules = (); dependencies = (); };
${ids.group} = { isa = PBXGroup; children = (${ids.source}, ${ids.products}); sourceTree = "<group>"; };
${ids.products} = { isa = PBXGroup; name = Products; children = (${ids.product}); sourceTree = "<group>"; };
${ids.source} = { isa = PBXFileReference; lastKnownFileType = sourcecode.c.c; path = main.c; sourceTree = "<group>"; };
${ids.product} = { isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = Essai.app; sourceTree = BUILT_PRODUCTS_DIR; };
${ids.build} = { isa = PBXBuildFile; fileRef = ${ids.source}; };
${ids.phase} = { isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = (${ids.build}); runOnlyForDeploymentPostprocessing = 0; };
${configs('{}', 'pc', 'pr')}
${configs(settings, 'tc', 'tr')}
BBBBBBBBBBBBBBBBBBBBBB01 = { isa = XCConfigurationList; buildConfigurations = (${ids.pc}, ${ids.pr}); defaultConfigurationIsVisible = 0; defaultConfigurationName = Release; };
BBBBBBBBBBBBBBBBBBBBBB02 = { isa = XCConfigurationList; buildConfigurations = (${ids.tc}, ${ids.tr}); defaultConfigurationIsVisible = 0; defaultConfigurationName = Release; };
}; }\n`;
}

test('a real Mac is associated, detected, and builds a .dmg and an .ipa', { skip, timeout: 900000 }, async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis vrai mac é-'));
  const shop = new Workshop({ directory: path.join(folder, 'mac-build'), owner: 'essai' });
  const ssh = path.join(os.homedir(), '.ssh'), keys = path.join(ssh, 'authorized_keys'), before = fs.existsSync(keys) ? fs.readFileSync(keys) : null;
  t.after(() => { shop.close(); if (before) fs.writeFileSync(keys, before); else fs.rmSync(keys, { force: true }); fs.rmSync(folder, { recursive: true, force: true }); });
  // The key goes in the way the assistant writes it: one more line.
  shop.link.ensureKey(); fs.mkdirSync(ssh, { recursive: true, mode: 0o700 });
  fs.appendFileSync(keys, `\nrestrict ${shop.link.publicKey()} zaalis\n`, { mode: 0o600 });
  shop.configure({ trigger: 'manual' });
  const { hostKey } = await shop.inspect({ address: '127.0.0.1' });
  const mac = await shop.associate({ address: '127.0.0.1', user: os.userInfo().username, hostKey });
  assert.equal(mac.chip, os.arch() === 'arm64' ? 'Silicon' : 'Intel'); t.diagnostic(JSON.stringify(shop.tools()));
  for (const [sdk, wanted] of [['macosx', /\.dmg$/], ['iphoneos', /\.ipa$/]]) {
    const root = path.join(folder, `Mon projet é ${sdk}`);
    fs.mkdirSync(path.join(root, 'Essai.xcodeproj'), { recursive: true });
    fs.writeFileSync(path.join(root, 'main.c'), 'int main(void) { return 0; }\n');
    fs.writeFileSync(path.join(root, 'Essai.xcodeproj', 'project.pbxproj'), xcodeProject('Essai', sdk));
    execFileSync('git', ['init', '-q'], { cwd: root });
    const { project } = await shop.view(root); t.diagnostic(JSON.stringify(project.choices.map((item) => item.id)));
    const choice = project.choices.find((item) => (sdk === 'macosx' ? /dmg-(arm64|x64|universal)$/ : /ipa$/).test(item.id)).id;
    const started = await shop.request(root, { choice, agreed: (await shop.prepare(shop.project(root), choice)).plan.digest });
    let run; do { await new Promise((resolve) => setTimeout(resolve, 1000)); run = shop.data.runs.find((item) => item.id === started.id); } while (!['done', 'failed', 'stopped', 'denied'].includes(run.state));
    assert.equal(run.state, 'done', JSON.stringify(run)); assert.ok(run.files.some((file) => wanted.test(file.name)), JSON.stringify(run.files));
  }
  await shop.dissociate(mac.id);
  assert.ok(!fs.readFileSync(keys, 'utf8').includes(' zaalis\n'), 'the key is gone from the Mac');
});
module.exports = { xcodeProject };
