// @ts-check
'use strict';

// How a project is compiled on the Mac: found from its files, or described by
// the project in zaalis.build.json, or typed by the user.
//
// A plan is a bash script made of the lines the user is shown. Names coming
// from the project (scheme, workspace, crate…) only enter it through `quote`.

const path = require('node:path');
const { MacError } = require('./errors');
const { obstacle, compareVersions, RUST_TARGETS } = require('./toolchain');
const { sha256 } = require('./project-files');

const CONFIG = 'zaalis.build.json';
const ARCH_LABEL = { arm64: 'Silicon', x64: 'Intel', both: 'Silicon + Intel', universal: 'universel' };
const APPLE_ARCH = { arm64: 'arm64', x64: 'x86_64', universal: 'arm64 x86_64' };

function quote(value) {
  const text = String(value);
  if (/[\x00-\x1f\x7f]/.test(text)) throw new MacError('bad_config', { message: 'Nom invalide dans le projet.' });
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}
const line = (...words) => words.filter((word) => word !== '').map(quote).join(' ');

// `files`: the paths of the project. `read`: the text of one of them, or ''.
class Project {
  constructor(files, read) { this.files = files; this.set = new Set(files); this.read = read; this.texts = new Map(); }
  has(name) { return this.set.has(name); }
  text(name) { if (!this.texts.has(name)) this.texts.set(name, this.has(name) ? String(this.read(name) || '') : ''); return this.texts.get(name); }
  json(name) { try { return JSON.parse(this.text(name).replace(/^\uFEFF/, '')) || {}; } catch { return {}; } }
  package() { return this.json('package.json'); }
  uses(name) { const pkg = this.package(); return !!(pkg.dependencies?.[name] || pkg.devDependencies?.[name]); }
  // The least nested file that matches.
  first(pattern) { return this.files.filter((name) => pattern.test(name) && !/(^|\/)(Pods|node_modules)\//.test(name)).sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1))[0] || ''; }
}

function install(project) {
  if (!project.has('package.json')) return [];
  if (project.has('pnpm-lock.yaml')) return ['npx --yes pnpm install'];
  if (project.has('yarn.lock')) return ['npx --yes yarn install'];
  if (project.has('bun.lock') || project.has('bun.lockb')) return ['npx --yes bun install'];
  return ['npm install --no-audit --no-fund'];
}

const target = (id, label, more) => ({ id, label, platform: 'macos', needs: [], rustTargets: [], ...more });
const macTargets = (format, arches, more = {}) => arches.map((arch) => target(`${format}-${arch}`, `macOS .${format} (${ARCH_LABEL[arch]})`, { format, arch, ...more }));
const rustFor = (arch) => (arch === 'universal' || arch === 'both' ? [RUST_TARGETS.arm64, RUST_TARGETS.x64] : [RUST_TARGETS[arch]]);

// Turns every application found into an .ipa. Without a signature it cannot
// be installed as is; it is meant to be signed later.
const IPA = (from) => [
  `for app in ${from}/*.app; do`,
  '  [ -d "$app" ] || continue',
  '  work="$(mktemp -d)" && mkdir "$work/Payload" && cp -R "$app" "$work/Payload/" || exit 1',
  '  (cd "$work" && zip -qry app.ipa Payload) || exit 1',
  '  mv "$work/app.ipa" "$ZAALIS_OUT/$(basename "$app" .app).ipa" && rm -rf "$work"',
  'done',
];
// A local (ad hoc) signature: an Apple Silicon Mac refuses to open an
// application that has none at all. It needs no Apple account.
const DMG = (from, identity) => [
  `for app in ${from}/*.app; do`,
  '  [ -d "$app" ] || continue',
  `  codesign --force --deep ${identity === '-' ? '' : '--options runtime --timestamp '}--sign ${quote(identity)} "$app" || exit 1`,
  '  name="$(basename "$app" .app)"; stage="$(mktemp -d)"',
  '  cp -R "$app" "$stage/" && ln -s /Applications "$stage/Applications" || exit 1',
  '  hdiutil create -volname "$name" -srcfolder "$stage" -ov -format UDZO "$ZAALIS_OUT/$name.dmg" || exit 1',
  '  rm -rf "$stage"',
  'done',
];
const rustup = (targets) => (targets.length ? [`if command -v rustup >/dev/null 2>&1; then rustup target add ${targets.join(' ')} || exit 1; fi`] : []);

/** @type {Array<{ id: string, label: string, find: (project: Project) => any }>} */
const KINDS = [
  { id: 'config', label: CONFIG, find: (project) => {
    if (!project.has(CONFIG)) return null;
    const builds = readConfig(project.text(CONFIG));
    return { scripts: [CONFIG], targets: builds.map((build, index) => target(`config-${index}`, build.name, { platform: build.platform, build })),
      plan: (chosen) => ({ lines: [...Object.entries(chosen.build.env).map(([name, value]) => `export ${name}=${quote(value)}`), chosen.build.command], artifacts: chosen.build.artifacts.map((pattern) => ['path', pattern]) }) };
  } },
  { id: 'script', label: 'Script macOS du projet', find: (project) => {
    const script = ['native/build_macos_dmg.sh', 'scripts/build_macos_dmg.sh', 'build_macos_dmg.sh'].find((name) => project.has(name));
    if (!script) return null;
    return { scripts: [script], targets: [target('dmg', 'macOS .dmg', { needs: ['tools', ...(project.has('package.json') ? ['node'] : []), ...(/\bcargo\b/.test(project.text(script)) ? ['rust'] : [])] })],
      plan: () => ({ lines: [...install(project), line('sh', script)], artifacts: [] }) };
  } },
  { id: 'npm-script', label: 'Script npm', find: (project) => {
    const scripts = project.package().scripts || {};
    const name = ['build:macos', 'build:mac', 'dist:mac', 'dist:macos', 'package:mac', 'make:mac'].find((item) => typeof scripts[item] === 'string');
    if (!name) return null;
    return { targets: [target('dmg', 'macOS .dmg', { needs: ['node'] })], plan: () => ({ lines: [...install(project), line('npm', 'run', name)], artifacts: [] }) };
  } },
  { id: 'tauri', label: 'Tauri', find: (project) => {
    const config = ['src-tauri/tauri.conf.json', 'src-tauri/tauri.conf.json5', 'src-tauri/Tauri.toml'].find((name) => project.has(name));
    if (!config) return null;
    const needs = ['tools', 'rust', ...(project.has('package.json') ? ['node'] : [])];
    return { scripts: [config, 'src-tauri/build.rs'], targets: ['arm64', 'x64', 'universal'].map((arch) => target(`dmg-${arch}`, `macOS .dmg (${ARCH_LABEL[arch]})`, { arch, needs, rustTargets: rustFor(arch) })),
      plan: (chosen) => {
        const triple = chosen.arch === 'universal' ? 'universal-apple-darwin' : RUST_TARGETS[chosen.arch];
        // CI=true: the .dmg is laid out without the Finder, which an SSH session cannot drive.
        const build = project.uses('@tauri-apps/cli') ? ['npx', 'tauri', 'build'] : ['cargo', 'tauri', 'build'];
        return { lines: [...install(project), ...rustup(chosen.rustTargets), 'export CI=true', line(...build, '--target', triple)], artifacts: [['path', `src-tauri/target/${triple}/release/bundle/*.dmg`], ['path', `src-tauri/target/${triple}/release/bundle/*.app`]] };
      } };
  } },
  { id: 'electron', label: 'Electron', find: (project) => {
    const builder = project.uses('electron-builder'), forge = project.uses('@electron-forge/cli');
    if (!builder && !forge) return null;
    const own = project.package().scripts || {}, before = own.build && !/electron-builder|electron-forge/.test(own.build) ? ['npm run build'] : [];
    const arches = builder ? ['arm64', 'x64', 'both', 'universal'] : ['arm64', 'x64', 'universal'];
    return { scripts: project.files.filter((name) => /^(electron-builder\.(ya?ml|json5?|js|cjs)|forge\.config\.(js|cjs|ts))$/.test(name)),
      targets: arches.map((arch) => target(`dmg-${arch}`, `macOS .dmg (${ARCH_LABEL[arch]})`, { arch, needs: ['node'], signable: true })),
      plan: (chosen, { signing }) => {
        const flags = { arm64: ['--arm64'], x64: ['--x64'], both: ['--arm64', '--x64'], universal: ['--universal'] }[chosen.arch];
        const lines = [...install(project), ...before, ...(signing === 'none' ? ['export CSC_IDENTITY_AUTO_DISCOVERY=false'] : [])];
        lines.push(builder ? line('npx', 'electron-builder', '--mac', 'dmg', ...flags, '--publish', 'never') : line('npx', 'electron-forge', 'make', '--platform', 'darwin', '--arch', chosen.arch));
        return { lines, artifacts: [] };
      } };
  } },
  { id: 'flutter', label: 'Flutter', find: (project) => {
    if (!/^\s*flutter\s*:/m.test(project.text('pubspec.yaml'))) return null;
    const targets = [];
    if (project.first(/^macos\//)) targets.push(target('dmg-universal', 'macOS .dmg (universel)', { arch: 'universal', needs: ['xcode', 'flutter', 'pods'], signable: true }));
    if (project.first(/^ios\//)) targets.push(target('ipa', 'iPhone et iPad .ipa', { platform: 'ios', needs: ['xcode', 'ios', 'flutter', 'pods'] }));
    if (!targets.length) return null;
    return { scripts: ['ios/Podfile', 'macos/Podfile', 'ios/Runner.xcodeproj/project.pbxproj', 'macos/Runner.xcodeproj/project.pbxproj'], targets,
      plan: (chosen, { identity }) => (chosen.platform === 'ios'
        ? { lines: ['flutter build ios --release --no-codesign || exit 1', ...IPA('build/ios/iphoneos')], artifacts: [] }
        : { lines: ['flutter build macos --release || exit 1', ...DMG('build/macos/Build/Products/Release', identity)], artifacts: [] }) };
  } },
  { id: 'react-native', label: 'React Native', find: (project) => {
    if (!project.uses('react-native') || !project.has('ios/Podfile')) return null;
    const container = project.first(/^ios\/[^/]+\.xcodeproj\/project\.pbxproj$/);
    if (!container) return null;
    const name = container.split('/')[1].replace(/\.xcodeproj$/, '');
    const apple = xcodeProject(project, `ios/${name}.xcworkspace`, name, ['ios']);
    return { scripts: ['ios/Podfile', container], targets: iosTargets(['node', 'pods']),
      plan: (chosen, options) => { const built = apple.plan(chosen, options); return { ...built, lines: [...install(project), '(cd ios && pod install) || exit 1', ...built.lines] }; } };
  } },
  { id: 'xcode', label: 'Xcode', find: (project) => {
    const workspace = /^(.*\.xcworkspace)\/contents\.xcworkspacedata$/.exec(project.first(/^(?!.*\.xcodeproj\/).*\.xcworkspace\/contents\.xcworkspacedata$/))?.[1] || '';
    const own = /^(.*\.xcodeproj)\/project\.pbxproj$/.exec(project.first(/\.xcodeproj\/project\.pbxproj$/))?.[1] || '';
    if (!workspace && !own) return null;
    const settings = own ? project.text(`${own}/project.pbxproj`) : '';
    const platforms = [];
    if (/macosx/.test(settings) || !settings) platforms.push('macos');
    if (/iphoneos|TARGETED_DEVICE_FAMILY/.test(settings)) platforms.push('ios');
    const shared = project.files.filter((name) => /\/xcshareddata\/xcschemes\/[^/]+\.xcscheme$/.test(name) && !/(^|\/)Pods\//.test(name));
    const names = shared.map((name) => path.posix.basename(name, '.xcscheme')), base = path.posix.basename(own || workspace).replace(/\.\w+$/, '');
    const scheme = names.includes(base) ? base : names.find((name) => !/tests?$/i.test(name)) || base;
    return xcodeProject(project, workspace || own, scheme, platforms.length ? platforms : ['macos'], [`${own}/project.pbxproj`, ...shared, ...(project.has('Podfile') ? ['Podfile'] : [])]);
  } },
  { id: 'cargo', label: 'Rust (Cargo)', find: (project) => {
    if (!project.has('Cargo.toml')) return null;
    const names = binaries(project);
    if (!names.length) return null;
    return { scripts: ['Cargo.toml', 'build.rs', '.cargo/config.toml'], targets: ['arm64', 'x64', 'universal'].map((arch) => target(`bin-${arch}`, `Programme macOS (${ARCH_LABEL[arch]})`, { arch, needs: ['tools', 'rust'], rustTargets: rustFor(arch) })),
      plan: (chosen) => {
        const lines = [...rustup(chosen.rustTargets), ...chosen.rustTargets.map((triple) => `cargo build --release --target ${triple} || exit 1`)];
        const made = (triple, name) => `target/${triple}/release/${name}`;
        if (chosen.arch !== 'universal') return { lines, artifacts: names.map((name) => ['path', made(chosen.rustTargets[0], name)]) };
        for (const name of names) lines.push(`lipo -create ${chosen.rustTargets.map((triple) => quote(made(triple, name))).join(' ')} -output "$ZAALIS_OUT/"${quote(name)} || exit 1`);
        return { lines, artifacts: [] };
      } };
  } },
];

function binaries(project) {
  const names = new Set();
  for (const file of project.files.filter((name) => /(^|\/)Cargo\.toml$/.test(name)).slice(0, 200)) {
    const text = project.text(file), folder = file.slice(0, -'Cargo.toml'.length);
    const own = /^\[package\][^[]*?^name\s*=\s*"([\w-]+)"/ms.exec(text)?.[1];
    for (const match of text.matchAll(/^\[\[bin\]\][^[]*?^name\s*=\s*"([\w-]+)"/gms)) names.add(match[1]);
    if (own && project.has(`${folder}src/main.rs`) && !/^\[\[bin\]\]/m.test(text)) names.add(own);
  }
  return [...names].slice(0, 20);
}

const iosTargets = (more = []) => [target('ipa', 'iPhone et iPad .ipa', { platform: 'ios', needs: ['xcode', 'ios', ...more], signable: true })];
function xcodeProject(project, container, scheme, platforms, scripts = []) {
  const where = [container.endsWith('.xcworkspace') ? '-workspace' : '-project', container, '-scheme', scheme, '-configuration', 'Release', '-derivedDataPath', 'DerivedData'];
  const pods = project.has('Podfile') ? ['pod install || exit 1'] : [], needs = pods.length ? ['pods'] : [];
  const unsigned = ['CODE_SIGNING_ALLOWED=NO', 'CODE_SIGNING_REQUIRED=NO', 'CODE_SIGN_IDENTITY='];
  return {
    scripts,
    targets: [...(platforms.includes('macos') ? macTargets('dmg', ['arm64', 'x64', 'universal'], { needs: ['xcode', ...needs], signable: true }) : []), ...(platforms.includes('ios') ? iosTargets(needs) : [])],
    plan: (chosen, { signing, identity, team, xcode }) => {
      if (chosen.platform !== 'ios') {
        return { lines: [...pods, line('xcodebuild', ...where, '-destination', 'generic/platform=macOS', `ARCHS=${APPLE_ARCH[chosen.arch]}`, 'ONLY_ACTIVE_ARCH=NO', ...unsigned, 'build') + ' || exit 1', ...DMG('DerivedData/Build/Products/Release', identity)], artifacts: [] };
      }
      if (signing === 'none') return { lines: [...pods, line('xcodebuild', ...where, '-sdk', 'iphoneos', '-destination', 'generic/platform=iOS', ...unsigned, 'build') + ' || exit 1', ...IPA('DerivedData/Build/Products/Release-iphoneos')], artifacts: [] };
      // The names of the export methods changed with Xcode 15.3.
      const recent = compareVersions(xcode || '0', '15.3') >= 0;
      const method = signing === 'store' ? (recent ? 'app-store-connect' : 'app-store') : recent ? 'debugging' : 'development';
      const plist = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>method</key><string>${method}</string><key>destination</key><string>export</string><key>signingStyle</key><string>automatic</string>${team ? `<key>teamID</key><string>${team}</string>` : ''}</dict></plist>`;
      return { lines: [...pods, 'work="$(mktemp -d)"', `printf '%s' ${quote(plist)} > "$work/options.plist"`,
        line('xcodebuild', ...where, '-destination', 'generic/platform=iOS', '-allowProvisioningUpdates', team ? `DEVELOPMENT_TEAM=${team}` : '') + ' -archivePath "$work/app.xcarchive" archive || exit 1',
        'xcodebuild -exportArchive -archivePath "$work/app.xcarchive" -exportOptionsPlist "$work/options.plist" -exportPath "$work/out" -allowProvisioningUpdates || exit 1',
        'mv "$work"/out/*.ipa "$ZAALIS_OUT/" && rm -rf "$work"'], artifacts: [] };
    },
  };
}

// zaalis.build.json: one build, or several under "builds".
function readConfig(text) {
  const bad = (message) => { throw new MacError('bad_config', { detail: message }); };
  let value;
  try { value = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch (error) { return bad(error.message); }
  const list = Array.isArray(value?.builds) ? value.builds : [value];
  if (!list.length || list.length > 10) bad('« builds » : 1 à 10 compilations.');
  return list.map((item, index) => {
    if (!item || typeof item.command !== 'string' || !item.command.trim() || item.command.length > 8000 || item.command.includes('\0')) bad('« command » manque.');
    const artifacts = item.artifacts === undefined ? [] : item.artifacts;
    if (!Array.isArray(artifacts) || artifacts.length > 20) bad('« artifacts » doit être une liste.');
    for (const pattern of artifacts) if (typeof pattern !== 'string' || !pattern || /^[/~]|(^|\/)\.\.(\/|$)|[\x00-\x1f\\]/.test(pattern)) bad('« artifacts » : chemins relatifs au projet, sans « .. ».');
    const env = item.env === undefined ? {} : item.env;
    if (typeof env !== 'object' || !env || Array.isArray(env)) bad('« env » doit être un objet.');
    for (const [name, content] of Object.entries(env)) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof content !== 'string' || /[\x00-\x1f]/.test(content)) bad(`« env » : ${name}.`);
    return { name: String(item.name || (list.length > 1 ? `Compilation ${index + 1}` : 'zaalis.build.json')).replace(/[\x00-\x1f]/g, ' ').slice(0, 60), platform: item.platform === 'ios' ? 'ios' : 'macos',
      command: item.command.replace(/\r\n/g, '\n').trim(), env, artifacts: artifacts.map((pattern) => pattern.replace(/^\.\//, '').replace(/\*\*\/?/g, '*')) };
  });
}

// Everything this project can be compiled with, the most specific first.
function detect(project) {
  const found = [];
  for (const kind of KINDS) {
    let recipe;
    try { recipe = kind.find(project); }
    catch (error) { if (kind.id !== 'config') continue; throw error; }
    if (recipe) found.push({ id: kind.id, label: kind.label, scripts: [], ...recipe });
  }
  return found;
}

// The choices to offer. An impossible one is listed with its reason.
function choices(recipes, tools) {
  const { MESSAGES } = require('./errors');
  return recipes.flatMap((recipe) => recipe.targets.map((item) => {
    const why = tools ? obstacle(tools, item) : '';
    return { id: `${recipe.id}:${item.id}`, label: item.label, recipe: recipe.label, platform: item.platform, signable: !!item.signable, available: !why, code: why, reason: why ? MESSAGES[why][0] : '', fix: why ? MESSAGES[why][1] : '' };
  }));
}

// The Mac's own processor first: what the user can open on it.
function preferred(list, tools) {
  const usable = list.filter((item) => item.available);
  const best = usable[0] && usable.filter((item) => item.id.split(':')[0] === usable[0].id.split(':')[0]);
  return (best?.find((item) => tools && item.id.endsWith(tools.arch)) || best?.[0] || list[0])?.id || '';
}

const SHELL = /\.(sh|bash|zsh|command|mk)$|(^|\/)(Makefile|gradlew)$/i;
const CODE = /\.(js|cjs|mjs|ts|cts|mts|py|rb|pl|swift|applescript)$/i;
const INTERPRETER = /\b(node|tsx|ts-node|bun|deno|python3?|ruby|perl|osascript|swift|require|import)\b/;

// The scripts a command starts, and those these scripts start in turn. A
// source file that is only compiled is not one of them: editing it does not
// ask for a new agreement.
function referenced(project, command, start) {
  const found = new Set(start.filter((name) => project.has(name))), queue = [...found], ran = new Set();
  const candidates = project.files.filter((name) => SHELL.test(name) || CODE.test(name)), scripts = project.package().scripts || {};
  const add = (name) => { if (project.has(name) && !found.has(name)) { found.add(name); queue.push(name); } };
  const runNpm = (name) => { for (const key of [`pre${name}`, name, `post${name}`]) if (typeof scripts[key] === 'string' && !ran.has(key)) { ran.add(key); scan(scripts[key], ''); } };
  const scan = (text, folder) => {
    for (const name of candidates) {
      if (found.has(name)) continue;
      const local = folder && name.startsWith(folder + '/') ? name.slice(folder.length + 1) : '';
      if (mentions(text, name) || (local && mentions(text, local))) add(name);
    }
    if (/\bmake\b/.test(text)) add('Makefile');
    if (/\b(npm|yarn|pnpm|bun)\s+(ci|i|install)\b/.test(text)) for (const name of ['install', 'prepublish', 'prepare']) runNpm(name);
    for (const match of text.matchAll(/\b(?:npm|yarn|pnpm|bun)\s+(?:run(?:-script)?\s+)?(?:-\S+\s+)*([\w:.-]+)/g)) runNpm(match[1]);
  };
  scan(command, '');
  while (queue.length && found.size < 300) {
    const name = queue.shift(), folder = path.posix.dirname(name);
    if (SHELL.test(name)) scan(project.text(name), folder === '.' ? '' : folder);
    else if (/\.[cm]?[jt]s$/.test(name)) {
      for (const match of project.text(name).matchAll(/(?:require\(|from\s+|import\s*\(?)\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
        const wanted = path.posix.join(folder, match[1]);
        for (const end of ['', '.js', '.cjs', '.mjs', '.ts', '/index.js']) add(wanted + end);
      }
    }
  }
  return { files: [...found].sort(), scripts: Object.fromEntries([...ran].sort().map((name) => [name, scripts[name]])) };
}
// Whether the text starts this file: a shell script as soon as it is named,
// code only on a line that names an interpreter.
function mentions(text, name) {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    if (/[\w.-]/.test(text[at - 1] || ' ') || /[\w-]/.test(text[at + name.length] || ' ')) continue;
    if (SHELL.test(name)) return true;
    if (INTERPRETER.test(text.slice(text.lastIndexOf('\n', at) + 1, at))) return true;
  }
  return false;
}

/**
 * The exact script to run and what the user's agreement covers.
 * @param {Project} project
 * @param {string} choice an id of `choices`
 * @param {{ command?: string, signing?: string, identity?: string, team?: string, tools?: any }} [options]
 */
function plan(project, choice, { command = '', signing = 'none', identity = '-', team = '', tools = null } = {}) {
  const recipes = detect(project), [recipeId, ...rest] = String(choice).split(':');
  const recipe = recipes.find((item) => item.id === recipeId), chosen = recipe?.targets.find((item) => item.id === rest.join(':'));
  if (!command && (!recipe || !chosen)) throw new MacError('no_recipe');
  if (team && !/^[A-Z0-9]{10}$/.test(team)) throw new MacError('no_team');
  const mode = chosen?.signable ? signing : 'none';
  const base = chosen ? recipe.plan(chosen, { signing: mode, identity: mode === 'none' ? '-' : identity, team, xcode: tools?.xcode }) : { lines: [], artifacts: [] };
  const custom = String(command).replace(/\r\n/g, '\n').trim();
  const text = custom || base.lines.join('\n');
  // package.json counts for the scripts it runs, not for its version number.
  const { files, scripts } = referenced(project, text, recipe?.scripts || []);
  const settings = /electron-builder|\bpkg\b/.test(text + Object.values(scripts).join('\n')) ? project.package().build || {} : {};
  const parts = [['commande', text], ...files.filter((name) => name !== 'package.json').map((name) => [name, project.text(name).replace(/\r\n/g, '\n')])];
  if (Object.keys(scripts).length || Object.keys(settings).length) parts.push(['package.json', JSON.stringify([scripts, settings])]);
  const covered = Object.fromEntries(parts.map(([name, content]) => [name, sha256(content)]));
  const artifacts = [...base.artifacts, ['made', '-'], ...(base.artifacts.length ? [] : [['search', '-']])];
  return {
    choice, label: chosen?.label || 'Commande personnalisée', recipe: recipe?.label || 'Commande personnalisée', platform: chosen?.platform || 'macos', signing: mode, identity, custom: !!custom,
    command: text, script: `set -o pipefail\n${custom ? '' : 'set -e\n'}${text}\n`, needs: custom ? [] : chosen.needs, rustTargets: custom ? [] : chosen.rustTargets,
    artifacts: artifacts.map((item) => item.join('\t')).join('\n') + '\n', covered, digest: sha256(JSON.stringify(covered)),
  };
}

module.exports = { Project, detect, choices, preferred, plan, quote, readConfig, CONFIG };
