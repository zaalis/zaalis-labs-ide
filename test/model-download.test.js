'use strict';

// Installing a model against a pretend Hugging Face that cuts, hangs, lies and
// forgets; then running it with a pretend engine.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-models-'));
process.env.ZAALIS_DATA_DIR = path.join(root, 'data');
// Windows refuses to delete the database the server still holds: it stays in the temporary folder.
test.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error; } });
const { download } = require('../src/services/model-download');
const ggufProcess = require('../src/runtime/gguf-process');

const model = Buffer.concat([Buffer.from('GGUF'), crypto.randomBytes(300_000)]);
const digest = (data) => crypto.createHash('sha256').update(data).digest('hex');
// `behave(request number, req, res)` answers, or returns the bytes to serve.
async function site(t, behave) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.range || '');
    const data = behave(seen.length, req, res) || null;
    if (!data) return;
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range || '')?.[1] || 0);
    res.writeHead(from ? 206 : 200, { ETag: '"v1"', 'Content-Length': data.length - from, ...(from ? { 'Content-Range': `bytes ${from}-${data.length - 1}/${data.length}` } : {}) });
    res.end(data.subarray(from));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, url: `http://127.0.0.1:${server.address().port}/m.gguf` };
}
const cutAt = (res, data, from, bytes) => { res.writeHead(from ? 206 : 200, { ETag: '"v1"', 'Content-Length': data.length - from, ...(from ? { 'Content-Range': `bytes ${from}-${data.length - 1}/${data.length}` } : {}) }); res.write(data.subarray(from, from + bytes), () => setTimeout(() => res.destroy(), 30)); };
const quick = { magic: 'GGUF', retryMs: [5, 5, 5], stallMs: 300 };
const place = (name) => path.join(root, name);

test('a cut or silent connection is resumed where it stopped, and the content is checked', async (t) => {
  const { seen, url } = await site(t, (count, req, res) => {
    if (count === 1) return cutAt(res, model, 0, 100_000);
    if (count === 2) return void res.writeHead(503).end();
    if (count === 3) { res.writeHead(206, { 'Content-Range': `bytes 100000-${model.length - 1}/${model.length}`, 'Content-Length': model.length - 100_000, ETag: '"v1"' }); return void res.write(model.subarray(100_000, 150_000)); } // then nothing
    return model;
  });
  const notes = new Set();
  await download(url, place('a.gguf'), { ...quick, sha256: digest(model), size: model.length, onNote: (note) => notes.add(note) });
  assert.deepEqual(seen, ['', 'bytes=100000-', 'bytes=100000-', 'bytes=150000-']);
  assert.ok(fs.readFileSync(place('a.gguf')).equals(model)); assert.ok(notes.has('retry') && notes.has('verify'));
  assert.ok(!fs.existsSync(place('a.gguf.part')) && !fs.existsSync(place('a.gguf.part.json')));
});

test('what was received is kept for the next attempt, for the same file only', async (t) => {
  let down = false;
  const { seen, url } = await site(t, (count, req, res) => { if (count === 1) return cutAt(res, model, 0, 120_000); if (down) return void res.writeHead(503).end(); return model; });
  down = true; await assert.rejects(download(url, place('b.gguf'), { ...quick, sha256: digest(model) }), /reprendra/);
  assert.equal(fs.statSync(place('b.gguf.part')).size, 120_000);
  down = false; await download(url, place('b.gguf'), { ...quick, sha256: digest(model) }); assert.equal(seen.at(-1), 'bytes=120000-');
  fs.writeFileSync(place('c.gguf.part'), 'other'); fs.writeFileSync(place('c.gguf.part.json'), '{"key":"other"}');
  await download(url, place('c.gguf'), { ...quick, sha256: digest(model) }); assert.equal(seen.at(-1), ''); assert.ok(fs.readFileSync(place('c.gguf')).equals(model));
});

test('a damaged file, a web page, a refusal or a full disk never installs anything', async (t) => {
  const { url, seen } = await site(t, (count, req, res) => {
    if (req.url.includes('html')) return void res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>');
    if (req.url.includes('gated')) return void res.writeHead(403).end();
    return Buffer.from('version https://git-lfs');
  });
  await assert.rejects(download(url, place('d.gguf'), { ...quick, sha256: digest(model) }), /abîmé/); assert.equal(seen.length, 2, 'one more try, no more');
  await assert.rejects(download(url, place('d.gguf'), quick), /pas un modèle GGUF/);
  await assert.rejects(download(`${url}?html`, place('d.gguf'), quick), /page web/);
  await assert.rejects(download(`${url}?gated`, place('d.gguf'), quick), /conditions/);
  await assert.rejects(download(url, place('d.gguf'), { ...quick, freeSpace: async () => 1000 }), /Pas assez de place/);
  const open = fs.promises.open; t.after(() => { fs.promises.open = open; });
  fs.promises.open = async (...args) => { const handle = await open(...args); if (args[1] !== 'r') handle.write = async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); }; return handle; };
  await assert.rejects(download(url, place('d.gguf'), quick), /Disque plein/); fs.promises.open = open;
  assert.ok(!fs.existsSync(place('d.gguf')));
});

test('the application: same names, split models, cancel, deletion, and an address copied from the browser', async (t) => {
  const downloads = require('../src/app/server/gguf-downloads'), real = globalThis.fetch; t.after(() => { globalThis.fetch = real; });
  const other = Buffer.concat([Buffer.from('GGUF'), Buffer.from('autre modèle')]), auth = [];
  const repos = { 'a/one': { 'm-Q4_K_M.gguf': model }, 'b/two': { 'm-Q4_K_M.gguf': other }, 'c/split': { 'x/s-Q4_K_M-00001-of-00002.gguf': model, 'x/s-Q4_K_M-00002-of-00002.gguf': other } };
  let hang = false;
  globalThis.fetch = async (address, options = {}) => {
    const url = new URL(address); auth.push(options.headers?.Authorization || '');
    const list = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(url.pathname);
    if (list) return Response.json({ siblings: Object.entries(repos[list[1]] || {}).map(([rfilename, data]) => ({ rfilename, size: data.length, lfs: { size: data.length, sha256: digest(data) } })) });
    const [, repo, file] = /^\/([^/]+\/[^/]+)\/resolve\/main\/(.+)$/.exec(decodeURIComponent(url.pathname)), data = repos[repo][file];
    if (hang) return new Response(new ReadableStream({ start(c) { c.enqueue(data.subarray(0, 10)); options.signal.addEventListener('abort', () => c.error(options.signal.reason)); } }), { headers: { 'Content-Length': String(data.length) } });
    return new Response(data, { headers: { 'Content-Length': String(data.length) } });
  };
  const install = async (input, options) => { const task = await downloads.startGgufPullTask(input, options); await task.promise; return task; };
  const names = () => downloads.listGgufModels().map((item) => item.name).sort();
  const one = await install({ repo: 'a/one', file: 'm-Q4_K_M.gguf' }); assert.deepEqual([one.status, one.error, one.total], ['success', '', model.length]);
  const two = await install({ url: 'https://huggingface.co/b/two/blob/main/m-Q4_K_M.gguf' }, { token: 'hf_x' });
  assert.equal(two.status, 'success', two.error); assert.deepEqual(names(), ['b_two_m-Q4_K_M.gguf', 'm-Q4_K_M.gguf']); assert.ok(auth.includes('Bearer hf_x'));
  assert.ok(fs.readFileSync(downloads.ggufModelPath('b_two_m-Q4_K_M.gguf')).equals(other));
  assert.equal((await install({ repo: 'b/two', file: 'm-Q4_K_M.gguf' })).name, 'b_two_m-Q4_K_M.gguf', 'installed once');
  const split = await install({ repo: 'https://huggingface.co/c/split' }); assert.deepEqual([split.status, split.total], ['success', model.length + other.length]);
  downloads.deleteGgufModel(split.name); downloads.deleteGgufModel(two.name); downloads.deleteGgufModel(one.name);
  assert.deepEqual(fs.readdirSync(downloads.MODELS_DIR), ['.sources.json']);
  hang = true; const task = await downloads.startGgufPullTask({ repo: 'a/one', file: 'm-Q4_K_M.gguf' });
  assert.equal(await downloads.startGgufPullTask({ repo: 'a/one', file: 'm-Q4_K_M.gguf' }), task, 'one download for two clicks');
  await new Promise((resolve) => setTimeout(resolve, 100)); task.stop.abort(new Error('x')); await task.promise;
  assert.equal(task.status, 'canceled'); assert.deepEqual(fs.readdirSync(downloads.MODELS_DIR), ['.sources.json']);
  for (const input of [{ url: 'http://example.com/a.gguf' }, { url: 'file:///etc/passwd' }, { repo: 'a/..', file: 'x.gguf' }, { repo: 'a/one', file: '../x.gguf' }, { repo: 'a/one', file: 'x.exe' }]) assert.throws(() => downloads.parseSource(input), JSON.stringify(input));
});

const FAKE = `#!/usr/bin/env node
const at = (name) => process.argv[process.argv.indexOf(name) + 1], mode = require('fs').readFileSync(at('-m'), 'utf8');
if (mode.includes('memory') && at('-ngl') !== '0') { console.error('ggml_vulkan: ErrorOutOfDeviceMemory'); process.exit(1); }
if (mode.includes('new')) { console.error("error loading model: unknown model architecture: 'futur9'"); process.exit(1); }
let ready = false; setTimeout(() => { ready = true; }, 200);
require('http').createServer((q, s) => { s.writeHead(ready ? 200 : 503); s.end(JSON.stringify({ status: 'ok', args: process.argv.slice(2) })); }).listen(Number(at('--port')), '127.0.0.1');`;
test('the engine says why it stops, falls back to the processor, and never takes another program for itself', { skip: process.platform === 'win32' && 'the pretend engine is a script' }, async (t) => {
  const engine = require('../src/app/server/gguf-engine'), { MODELS_DIR } = require('../src/app/server/gguf-downloads');
  for (const variant of ['vulkan', 'cpu', 'metal']) { const dir = path.join(engine.ENGINE_DIR, variant); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'llama-server'), FAKE, { mode: 0o755 }); }
  for (const [name, text] of [['good', 'x'], ['big', 'memory'], ['new', 'new']]) fs.writeFileSync(path.join(MODELS_DIR, `${name}.gguf`), text);
  const squatter = http.createServer((q, s) => s.end('{"status":"ok"}')); await new Promise((resolve) => squatter.listen(ggufProcess.PORT, '127.0.0.1', resolve).once('error', resolve)); t.after(() => squatter.close());
  t.after(() => engine.engineProc?.kill());
  await Promise.all([engine.ensureEngine('good.gguf', 'vulkan'), engine.ensureEngine('good.gguf', 'vulkan')]);
  assert.notEqual(engine.enginePort, ggufProcess.PORT); const { pid } = engine.engineProc;
  const { args } = await (await fetch(`http://127.0.0.1:${engine.enginePort}/`)).json(); assert.equal(args[args.indexOf('-ngl') + 1], '999');
  await engine.ensureEngine('good.gguf', 'vulkan'); assert.equal(engine.engineProc.pid, pid, 'already there');
  await engine.ensureEngine('big.gguf', 'vulkan'); const fallback = engine.engineProc.pid; assert.notEqual(fallback, pid);
  await engine.ensureEngine('big.gguf', 'vulkan'); assert.equal(engine.engineProc.pid, fallback, 'not started again at each message');
  const from = Date.now(); await assert.rejects(engine.ensureEngine('new.gguf', 'vulkan'), /trop récent.*futur9/); assert.ok(Date.now() - from < 5000); assert.equal(engine.engineProc, null);
  assert.match(ggufProcess.explain('', 3221225781).message, /Visual C\+\+/); assert.match(ggufProcess.explain('a\nerror: x', 2).message, /code 2.*error: x/);
});

test('Ollama: its progress comes through, its refusals too, and leaving stops it', async (t) => {
  const { app } = require('../src/app/server/environment'); require('../src/app/server/model-catalog-routes');
  let left = false;
  const ollama = http.createServer((req, res) => { let body = ''; req.on('data', (c) => { body += c; }).on('end', () => {
    const { name } = JSON.parse(body); if (name === 'none') return res.writeHead(404).end('{"error":"model not found"}');
    res.write('{"status":"pulling","digest":"a","total":10,"completed":5}\n'); if (name === 'slow') return void res.on('close', () => { left = true; }); res.end('{"status":"success"}\n'); }); });
  await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve)); const ide = await new Promise((resolve) => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
  t.after(() => { for (const server of [ollama, ide]) { server.closeAllConnections(); server.close(); } });
  const pull = (name, port = ollama.address().port, options = {}) => fetch(`http://127.0.0.1:${ide.address().port}/api/ollama-pull?name=${name}&url=${encodeURIComponent(`http://127.0.0.1:${port}`)}`, options);
  assert.deepEqual((await (await pull('ok')).text()).trim().split('\n').map((line) => JSON.parse(line).status), ['pulling', 'success']);
  assert.match(await (await pull('none')).text(), /model not found/); assert.match(await (await pull('ok', 1)).text(), /Ollama ne répond pas/);
  const stop = new AbortController(), response = await pull('slow', undefined, { signal: stop.signal }); await response.body.getReader().read(); stop.abort();
  for (let i = 0; i < 50 && !left; i++) await new Promise((resolve) => setTimeout(resolve, 20)); assert.equal(left, true);
});
