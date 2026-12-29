'use strict';
// Real measure of the Claude subscription path: the Rust core, the adapter and
// the signed-in Claude Code program, on a throwaway project with a real bug.
// Uses the account's quota (a few cents of Haiku). Figures come from Claude.
//   node scripts/claude-cache-benchmark.cjs [agentd.exe] [adapter.js] [label]
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Started from Claude Code itself, its variables would change the program's behaviour.
for (const key of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC|ENABLE_|MCP_)/i.test(key) && key !== 'CLAUDE_CONFIG_DIR') delete process.env[key];

const { RustAgentBridge } = require('../src/agent/rust-agent-bridge');
const [executable, adapterFile, label = 'actuel'] = process.argv.slice(2);
const adapter = require(adapterFile ? path.resolve(adapterFile) : '../src/accounts/claude-code');

function project(root) {
  const filler = (name) => Array.from({ length: 90 }, (_, i) => `function ${name}Step${i}(value) { return value + ${i}; }`).join('\n');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'boutique', scripts: { test: 'node test.js' } }, null, 2));
  fs.writeFileSync(path.join(root, 'src', 'cart.js'), `const { discount } = require('./discount');\n${filler('cart')}\nfunction total(items, code) {\n  const sum = items.reduce((n, item) => n + item.price * item.quantity, 0);\n  return discount(sum, code);\n}\nmodule.exports = { total };\n`);
  fs.writeFileSync(path.join(root, 'src', 'discount.js'), `${filler('discount')}\nfunction discount(sum, code) {\n  if (code === 'DIX') return sum - 10; // 10 %\n  return sum;\n}\nmodule.exports = { discount };\n`);
  fs.writeFileSync(path.join(root, 'test.js'), "const assert = require('node:assert');\nconst { total } = require('./src/cart');\nassert.equal(total([{ price: 50, quantity: 4 }]), 200);\nassert.equal(total([{ price: 50, quantity: 4 }], 'DIX'), 180);\nconsole.log('OK');\n");
}

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-claude-bench-'));
  const root = path.join(temp, 'boutique');
  project(root);
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    try {
      let usage;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for await (const part of adapter.streamCompletion(JSON.parse(raw), {})) {
        if (part.usage) usage = part.usage;
        res.write(`data: ${JSON.stringify(part)}\n\n`);
      }
      calls.push({ input: usage.prompt_tokens, cached: usage.prompt_tokens_details?.cached_tokens || 0, output: usage.completion_tokens });
      res.end('data: [DONE]\n\n');
    } catch (error) { console.error(label, error.code, error.message); res.end(`data: ${JSON.stringify({ error: { message: error.message } })}\n\n`); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const bridge = new RustAgentBridge({ baseDir: path.join(__dirname, '..'), dataDir: path.join(temp, 'data') });
  if (executable && executable !== '-') bridge.executable = fs.realpathSync(executable);
  try {
    const options = { userId: 'bench', root, model: 'compat', submodel: 'bench::haiku', permissionMode: 'auto', history: [],
      modelCapabilities: { max_context: 200000, native_tools: true, vision: false },
      runtimeConfig: { compatEndpoints: [{ id: 'bench', base_url: `http://127.0.0.1:${server.address().port}/v1`, key: 'test' }] },
      signal: AbortSignal.timeout(280000) };
    const started = Date.now();
    const first = await bridge.run({ ...options, message: 'Le test du projet échoue (node test.js). Lis test.js, src/cart.js puis src/discount.js, trouve la cause, corrige le code sans toucher au test, puis relance le test.' }, () => {});
    const second = await bridge.run({ ...options, sessionId: first.sessionId, message: 'Ajoute le code promo VINGT (20 %) dans src/discount.js, puis vérifie avec une commande node.' }, () => {});
    let passed = true;
    try {
      execFileSync(process.execPath, ['test.js'], { cwd: root, stdio: 'ignore' });
      execFileSync(process.execPath, ['-e', "require('assert').equal(require('./src/cart').total([{price:50,quantity:4}],'VINGT'),160)"], { cwd: root, stdio: 'ignore' });
    } catch { passed = false; }
    const sum = (key) => calls.reduce((n, call) => n + call[key], 0);
    const input = sum('input'), cached = sum('cached');
    // Published price ratios: 1-hour cache write ×2, cache read ×0.1.
    console.log(JSON.stringify({ label, passed, calls: calls.length, input, cached, fresh: input - cached, output: sum('output'),
      weighted: Math.round((input - cached) * 2 + cached * 0.1), perCall: Math.round(((input - cached) * 2 + cached * 0.1) / calls.length), seconds: Math.round((Date.now() - started) / 1000),
      rounds: calls.map((call) => `${call.input}/${call.cached}`), answer: String(second.response).slice(0, 120) }));
  } finally {
    await bridge.close();
    server.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(label, error); process.exitCode = 1; });
