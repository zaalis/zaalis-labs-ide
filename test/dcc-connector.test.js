'use strict';

// Maya and Houdini connectors, without either application: a fake install
// folder, a temporary home and a fake bridge on a local socket.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const dcc = require('../src/integrations/dcc/connector');

const sourceDirs = [path.join(__dirname, '..', 'native')];
const windows = process.platform === 'win32';

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-dcc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const houdiniRoot = path.join(root, 'Houdini 31.5.123');
  fs.mkdirSync(path.join(houdiniRoot, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(houdiniRoot, 'bin', 'houdini.exe'), '');
  const env = { ZAALIS_HOME: path.join(root, 'home'), ZAALIS_DOCUMENTS: path.join(root, 'docs'), ProgramFiles: path.join(root, 'none') };
  // The registry is the source of the install path: any version, any drive.
  const registry = async () => `    31.5.0.123    REG_SZ    ${houdiniRoot}\\\r\n`;
  return { root, env, registry };
}

test('Houdini is found wherever it is, and installed with one package file', { skip: !windows }, async (t) => {
  const { root, env, registry } = sandbox(t);
  const legacy = path.join(root, 'docs', 'houdini31.5', 'packages', 'houdini_mcp.json');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, '{"env":[{"HOUDINI_MCP_PORT":  "9877"}]}');
  const houdini = dcc.create('houdini', { env, registry, sourceDirs });
  const before = await houdini.status({ quick: true });
  assert.equal(before.state, 'install');
  assert.equal(before.version, '31.5.123');
  assert.equal(before.legacy, true);
  const after = await houdini.install();
  assert.equal(after.state, 'ready');
  assert.ok(fs.existsSync(path.join(root, 'docs', 'houdini31.5', 'packages', 'zaalis_houdini.json')));
  assert.ok(fs.existsSync(path.join(root, 'home', 'dcc', 'houdini', 'scripts', 'python', 'zaalis_houdini_bridge', 'core.py')));
  assert.ok(!fs.existsSync(legacy), 'the package on the Blender port is set aside');
  assert.ok(fs.existsSync(`${legacy}.disabled-by-zaalis`), 'and kept');
});

test('the three applications can never share a port', () => {
  const core = fs.readFileSync(path.join(sourceDirs[0], 'dcc-common', 'core.py'), 'utf8');
  const ranges = [...core.matchAll(/"(\w+)": \((\d+), (\d+)\)/g)].map((m) => [Number(m[2]), Number(m[3])]);
  assert.equal(ranges.length, 2);
  const all = [...ranges, [9876, 9877]].sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < all.length; i++) assert.ok(all[i][0] > all[i - 1][1], 'ranges overlap');
});

test('read-only hides and refuses everything that writes', async () => {
  for (const id of ['maya', 'houdini']) {
    const connector = dcc.create(id, { env: { ZAALIS_HOME: path.join(os.tmpdir(), 'zaalis-none') }, sourceDirs });
    const list = async (readOnly) => (await connector.handleRpc({ id: 1, method: 'tools/list' }, { readOnly })).result.tools.map((tool) => tool.name);
    const full = await list(false);
    const safe = await list(true);
    assert.ok(full.includes('execute_python') && full.includes('render_start'));
    assert.ok(!safe.includes('execute_python') && !safe.includes('render_start') && safe.includes('scene_info'));
    const refused = await connector.callTool('execute_python', { code: '1' }, { readOnly: true });
    assert.equal(refused.isError, true);
  }
});

// Every Python source under a folder, at any depth.
const sources = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) return entry.name === '__pycache__' ? [] : sources(full);
  return entry.name.endsWith('.py') ? [fs.readFileSync(full, 'utf8')] : [];
});

test('every tool has a matching command in its bridge', () => {
  const folders = { maya: path.join(sourceDirs[0], 'maya', 'zaalis_maya_bridge'), houdini: path.join(sourceDirs[0], 'houdini', 'scripts', 'python', 'zaalis_houdini_bridge') };
  for (const [id, folder] of Object.entries(folders)) {
    const python = sources(folder).join('\n');
    const names = new Set();
    for (const tool of dcc.DEFINITIONS[id].TOOLS) {
      assert.match(tool.name, /^[a-z0-9_]{1,64}$/);
      assert.ok(!names.has(tool.name), `${id}: ${tool.name} listed twice`);
      names.add(tool.name);
      if (tool.local) continue;
      const wanted = !tool.extended ? tool.command : id === 'maya' ? `tool_${tool.name}` : tool.upstream;
      assert.match(python, new RegExp(`def ${wanted}\\(`), `${id}: ${tool.name}`);
    }
  }
  assert.ok(dcc.DEFINITIONS.houdini.TOOLS.length > 200 && dcc.DEFINITIONS.maya.TOOLS.length > 100);
});

test('the bridges ship their bundled tools and licences', () => {
  const apps = require('../src/integrations/dcc/apps');
  for (const id of ['maya', 'houdini']) {
    const files = apps[id].payload(path.join(sourceDirs[0], id), path.join(sourceDirs[0], 'dcc-common'));
    assert.ok(files.every(([source]) => fs.statSync(source).isFile()));
    const targets = files.map(([, target]) => target.replace(/\\/g, '/'));
    assert.ok(targets.some((t) => t.endsWith('/extended.py')));
    assert.ok(targets.some((t) => /_vendor\/LICENSE\./.test(t)));
    assert.ok(targets.some((t) => /_vendor\/.+\/.+\.py$/.test(t)), `${id}: sub-folders`);
  }
});

// A stand-in bridge: answers ping with its scene, and records the calls.
async function fakeBridge(t, env, { app = 'houdini', pid = process.pid, started, scene, seen }) {
  const server = net.createServer((socket) => {
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk;
      if (!data.includes('\n')) return;
      const request = JSON.parse(data);
      if (request.command !== 'ping') seen?.push({ scene, ...request });
      socket.end(JSON.stringify({ ok: true, result: request.command === 'ping' ? { bridge: 'zaalis', app, scene, release: '22.0' } : { scene } }) + '\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const dir = path.join(env.ZAALIS_HOME, 'bridges', app);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, port: server.address().port, token: 'secret', started }));
  return server;
}

test('the session in use stays until it closes, and can be chosen', async (t) => {
  const { env } = sandbox(t);
  const seen = [];
  const first = await fakeBridge(t, env, { pid: process.pid, started: 100, scene: 'a.hip', seen });
  const houdini = dcc.create('houdini', { env, sourceDirs });
  const call = async (name, args = {}) => JSON.parse((await houdini.callTool(name, args)).content[0].text).result;
  assert.equal((await call('scene_info')).scene, 'a.hip');
  // Another session opens later, on another port: the tools do not jump to it.
  await fakeBridge(t, env, { pid: process.ppid, started: 200, scene: 'b.hip', seen });
  assert.equal((await call('scene_info')).scene, 'a.hip');
  const listed = await call('bridge_sessions');
  assert.deepEqual(listed.map((s) => [s.scene, s.active]).sort(), [['a.hip', true], ['b.hip', false]]);
  await call('select_session', { pid: process.ppid });
  assert.equal((await call('scene_info')).scene, 'b.hip');
  // An extended tool goes through the single `ext` command.
  await call('get_scene_summary');
  assert.deepEqual([seen.at(-1).command, seen.at(-1).params], ['ext', { tool: 'get_scene_summary', arguments: {} }]);
  first.close();
});

test('when the scene in use closes, the other open one is not changed without a word', async (t) => {
  const { env } = sandbox(t), seen = [];
  await fakeBridge(t, env, { started: 200, scene: 'a.hip', seen });
  const houdini = dcc.create('houdini', { env, sourceDirs });
  assert.equal((await houdini.callTool('execute_python', { code: '1' })).isError, false);
  fs.rmSync(path.join(env.ZAALIS_HOME, 'bridges', 'houdini', `${process.pid}.json`));
  await houdini.status({ quick: true }); // Houdini is closed for a while
  await fakeBridge(t, env, { pid: process.ppid, started: 300, scene: 'b.hip', seen });
  const refused = await houdini.callTool('execute_python', { code: '2' });
  assert.equal(refused.isError, true); assert.match(refused.content[0].text, /« a\.hip » a été fermée.*« b\.hip »/);
  assert.equal((await houdini.callTool('scene_info', {})).isError, false, 'looking is allowed');
  assert.equal(seen.filter((call) => call.command === 'execute_python').length, 1);
  await houdini.callTool('select_session', { pid: process.ppid });
  assert.equal((await houdini.callTool('execute_python', { code: '3' })).isError, false);
});

const python = spawnSync(process.env.PYTHON || 'python3', ['--version']).status === 0 ? process.env.PYTHON || 'python3' : '';
test('the real bridge core: announced, one command at a time, and what was given up is not run', { skip: !python && 'no Python here' }, async (t) => {
  const { env, root } = sandbox(t), log = path.join(root, 'ran.txt');
  const child = spawn(python, ['-c', `import sys, time
sys.path.insert(0, sys.argv[1])
import core
def work(name, seconds=0):
    time.sleep(seconds)
    open(sys.argv[2], "a").write(name + "\\n")
    return name
bridge = core.Bridge("maya", "1", {"work": work}, {"work"}, lambda call: call(), describe=lambda: {"scene": "é.ma"})
bridge.start()
sys.stdin.read()
bridge.stop()
`, path.join(sourceDirs[0], 'dcc-common'), log], { env: { ...process.env, ...env }, stdio: ['pipe', 'ignore', 'inherit'] });
  t.after(() => child.kill());
  let info; for (let i = 0; i < 100 && !info; i++) { await new Promise((resolve) => setTimeout(resolve, 50)); [info] = dcc.announced('maya', env); }
  assert.equal(info.scene, 'é.ma'); assert.ok(info.port >= 47130 && info.port <= 47149);
  const ask = (params, more = {}) => dcc.send({ command: 'work', params }, { port: info.port, token: info.token, ...more });
  assert.deepEqual(await dcc.send({ command: 'work', params: { name: 'x' } }, { port: info.port, token: 'wrong' }), { ok: false, error: 'Bad token' });
  assert.match((await dcc.send({ command: 'work', params: { name: 'x' }, readOnly: true }, { port: info.port, token: info.token })).error, /Read-only/);
  const halt = new AbortController(), slow = ask({ name: 'long', seconds: 0.6 }); await new Promise((resolve) => setTimeout(resolve, 100));
  const given = assert.rejects(ask({ name: 'abandonné' }, { signal: halt.signal }), { code: 'bridge-stopped' }), next = ask({ name: 'suivant' });
  await new Promise((resolve) => setTimeout(resolve, 100)); halt.abort(); await given;
  assert.equal((await dcc.send({ command: 'ping' }, { port: info.port, token: info.token })).result.busy, true, 'a long command does not hide the bridge');
  assert.deepEqual([(await slow).result, (await next).result], ['long', 'suivant']);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split(/\r?\n/), ['long', 'suivant']); // Python writes CRLF on Windows
  child.stdin.end(); await new Promise((resolve) => child.once('exit', resolve)); assert.deepEqual(dcc.announced('maya', env), []);
});

test('an installed bridge follows the updates of the IDE by itself, and only an installed one', async (t) => {
  const { root, env, registry } = sandbox(t);
  // The installed application, whatever the system this test runs on.
  const apps = require('../src/integrations/dcc/apps'), real = apps.houdini.installations, processes = apps.houdini.processes;
  apps.houdini.installations = async () => [{ version: '31.5.123', root, exe: path.join(root, 'Houdini 31.5.123', 'bin', 'houdini.exe') }];
  apps.houdini.processes = ['zaalis-none.exe'];
  t.after(() => { apps.houdini.installations = real; apps.houdini.processes = processes; });
  const houdini = dcc.create('houdini', { env, registry, sourceDirs }), home = path.join(env.ZAALIS_HOME, 'dcc', 'houdini'), core = path.join(home, 'scripts', 'python', 'zaalis_houdini_bridge', 'core.py');
  assert.equal((await houdini.status()).state, 'install'); assert.ok(!fs.existsSync(home));
  assert.equal((await houdini.install()).state, 'ready');
  fs.writeFileSync(core, 'old'); fs.writeFileSync(path.join(home, 'zaalis.stamp'), 'old');
  const bridge = await fakeBridge(t, env, { scene: 'a.hip' });
  const open = await houdini.status(); assert.deepEqual([open.state, open.outdated, fs.readFileSync(core, 'utf8')], ['ready', true, 'old']);
  bridge.close(); fs.rmSync(path.join(env.ZAALIS_HOME, 'bridges'), { recursive: true });
  const after = await houdini.status(); assert.deepEqual([after.state, after.outdated], ['ready', false]);
  assert.match(fs.readFileSync(core, 'utf8'), /class Bridge/); assert.ok(!fs.existsSync(`${home}.new`));
});

test('extended tools are documented on demand and hidden when they write in read-only mode', async () => {
  const houdini = dcc.create('houdini', { env: { ZAALIS_HOME: path.join(os.tmpdir(), 'zaalis-none') }, sourceDirs });
  const help = JSON.parse((await houdini.callTool('tool_help', { names: ['set_keyframe', 'nope'] })).content[0].text).result;
  assert.deepEqual(help[0].parameters.required, ['node_path', 'parm_name', 'frame', 'value']);
  assert.equal(help[1].error, 'outil inconnu');
  const refused = await houdini.callTool('set_keyframe', { node_path: '/obj', parm_name: 'tx', frame: 1, value: 0 }, { readOnly: true });
  assert.equal(refused.isError, true);
});

test('a tool call reaches the announced bridge with its token and read-only flag', async (t) => {
  const { env } = sandbox(t);
  const seen = [];
  const server = net.createServer((socket) => {
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk;
      if (!data.includes('\n')) return;
      const request = JSON.parse(data);
      seen.push(request);
      socket.end(JSON.stringify({ ok: true, result: request.command === 'ping' ? { bridge: 'zaalis', app: 'maya' } : { units: 'cm' } }) + '\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const dir = path.join(env.ZAALIS_HOME, 'bridges', 'maya');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, port: server.address().port, token: 'secret' }));
  fs.writeFileSync(path.join(dir, '999999999.json'), JSON.stringify({ pid: 999999999, port: 1, token: 'x' }));
  const maya = dcc.create('maya', { env, sourceDirs });
  const reply = await maya.callTool('scene_info', {}, { readOnly: true });
  assert.equal(reply.isError, false);
  assert.match(reply.content[0].text, /"units": "cm"/);
  assert.deepEqual([seen.at(-1).command, seen.at(-1).token, seen.at(-1).readOnly], ['scene_info', 'secret', true]);
  assert.ok(!fs.existsSync(path.join(dir, '999999999.json')), 'a dead application is forgotten');
});
