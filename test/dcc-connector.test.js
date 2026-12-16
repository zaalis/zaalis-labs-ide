'use strict';

// Maya and Houdini connectors, without either application: a fake install
// folder, a temporary home and a fake bridge on a local socket.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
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
