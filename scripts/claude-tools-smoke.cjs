'use strict';
// Real check of the language server and of `process wait` with a Claude
// subscription, on a throwaway TypeScript project. Uses the account's quota.
//   node scripts/claude-tools-smoke.cjs <model> [agentd.exe|-] [effort] [label]
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Started from Claude Code itself, its variables would change the program's behaviour.
for (const key of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC|ENABLE_|MCP_)/i.test(key) && key !== 'CLAUDE_CONFIG_DIR') delete process.env[key];

const { RustAgentBridge } = require('../src/agent/rust-agent-bridge');
const adapter = require('../src/accounts/claude-code');
const [model = 'sonnet', executable, effort = 'low', label = model] = process.argv.slice(2);
const typescript = path.join(path.dirname(require.resolve('typescript/package.json')), 'lib');

// `apply` exists in three classes: text search alone mixes them.
function project(root) {
  const write = (name, text) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  write('node_modules/typescript/lib/tsserver.js', `require(${JSON.stringify(path.join(typescript, 'tsserver.js'))})`);
  write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'es2022', module: 'nodenext' }, include: ['src'] }));
  for (const name of ['Discount', 'Filter', 'Patch']) write(`src/${name.toLowerCase()}.ts`, `export class ${name} {\n  constructor(readonly rate: number) {}\n  apply(value: number): number { return value * this.rate; }\n}\n`);
  for (let i = 0; i < 12; i += 1) {
    const [name, other] = i % 3 === 0 ? ['Discount', 'Filter'] : i % 3 === 1 ? ['Filter', 'Patch'] : ['Patch', 'Filter'];
    write(`src/use${i}.ts`, `import { ${name} } from './${name.toLowerCase()}.js';\nimport { ${other} } from './${other.toLowerCase()}.js';\nconst first = new ${name}(${i}), second = new ${other}(2);\nexport const value${i} = first.apply(${i}) + second.apply(1);\n`);
  }
  write('build.js', "setTimeout(() => { console.log('paquet prêt : code 7319'); }, 6000);\n");
}

const PROMPTS = [
  'Renomme la méthode apply de la classe Discount (src/discount.ts) en applyDiscount, avec toutes ses références et seulement elles. Vérifie qu’il ne reste pas d’erreur TypeScript. Réponds en une phrase.',
  'Lance node build.js en arrière-plan, attends sa fin, puis donne-moi seulement le code affiché.',
];

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zaalis-tools-'));
  const root = path.join(temp, 'boutique');
  project(root);
  let offered;
  const calls = [], used = [], efforts = new Set();
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    try {
      const body = { ...JSON.parse(raw), reasoning_effort: effort };
      efforts.add(body.reasoning_effort);
      offered ||= (body.tools || []).map((tool) => tool.function.name);
      let usage;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for await (const part of adapter.streamCompletion(body, {})) {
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
    const options = { userId: 'bench', root, model: 'compat', submodel: `bench::${model}`, permissionMode: 'auto', history: [],
      modelCapabilities: { max_context: 200000, native_tools: true, vision: false },
      runtimeConfig: { compatEndpoints: [{ id: 'bench', base_url: `http://127.0.0.1:${server.address().port}/v1`, key: 'test' }] },
      signal: AbortSignal.timeout(240000) };
    const started = Date.now(), answers = [], rounds = [];
    let sessionId;
    for (const message of PROMPTS) {
      const before = calls.length;
      const result = await bridge.run({ ...options, sessionId, message }, (event) => {
        if (event.type === 'tool_started') used.push([event.tool, event.input?.operation || event.input?.action || event.input?.name].filter(Boolean).join(':'));
      });
      sessionId = result.sessionId;
      answers.push(String(result.response).slice(0, 160));
      rounds.push(calls.length - before);
    }
    const source = (name) => fs.readFileSync(path.join(root, 'src', name), 'utf8');
    let types = true;
    try { execFileSync(process.execPath, [path.join(typescript, 'tsc.js'), '-p', '.'], { cwd: root, stdio: 'ignore' }); } catch { types = false; }
    const renamed = /applyDiscount\(value/.test(source('discount.ts')) && [0, 3, 6, 9].every((i) => /first\.applyDiscount\(/.test(source(`use${i}.ts`)) && /second\.apply\(/.test(source(`use${i}.ts`)))
      && [1, 2, 4, 5, 7, 8, 10, 11].every((i) => !source(`use${i}.ts`).includes('applyDiscount'));
    const sum = (key) => calls.reduce((n, call) => n + call[key], 0);
    console.log(JSON.stringify({ label, efforts: [...efforts], renamed, types, built: answers[1].includes('7319'), rounds, input: sum('input'), cached: sum('cached'), fresh: sum('input') - sum('cached'), output: sum('output'), seconds: Math.round((Date.now() - started) / 1000), tools: offered.length, lsp: offered.includes('lsp'), used, answers }));
  } finally {
    await bridge.close();
    server.close();
    // Windows frees the folder a moment after the end of the processes in it.
    await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}
main().catch((error) => { console.error(label, error); process.exitCode = 1; });
