'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const tls = require('node:tls');
const { execFile } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');

const hash = data => createHash('sha256').update(data).digest('hex');
const worker = fs.readFileSync(path.join(__dirname, 'worker.py'), 'utf8');
const envRoot = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
const dev = path.resolve(__dirname, '../../.tmp/hre', envRoot);
const installed = path.join(os.homedir(), '.zaalis', 'hre', envRoot);
const python = process.env.ZAALIS_HRE_PYTHON || (!process.pkg && fs.existsSync(dev) ? dev : installed);

const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const unit = { type: 'string', pattern: '^[a-zA-ZµΩÅ_]{1,32}$' };
const id = { type: 'string', pattern: '^[a-f0-9-]{36}$' };
function tool(name, description, properties = {}, required = []) {
  return { name, description, inputSchema: { type: 'object', additionalProperties: false, properties, required } };
}
const tools = [
  tool('status', 'Versions et disponibilité des moteurs'),
  tool('atom', 'Spectre H dans le vide, masse réduite. Par défaut 2 → 1.', { upper: integer(2, 100), lower: integer(1, 99) }),
  tool('radial', 'Schrödinger radial H 1s, 2s par différences finies sur trois grilles'),
  tool('symbolic', 'SymPy, normalisation et résidu de Schrödinger 1s'),
  tool('convert', 'Pint, conversion entre unités simples compatibles', { value: { type: 'number' }, from: unit, to: unit }, ['value', 'from', 'to']),
  tool('molecule', 'RDKit, formule et masse exacte H2'),
  tool('vibration', 'OpenMM, trajectoire harmonique H2 à partir des constantes NIST', { stretch_pm: integer(1, 5) }),
  tool('qe', 'Quantum ESPRESSO, énergie SCF de H₂ en supercellule périodique', { distance_pm: integer(40, 300), cutoff_ry: integer(20, 100), cell_bohr: integer(14, 26) }),
  tool('search', 'Recherche publique de publications, envoie uniquement query au catalogue choisi',
    { catalog: { type: 'string', enum: ['crossref', 'europepmc', 'openalex', 'arxiv'] }, query: { type: 'string', pattern: '^.{3,180}$' } }, ['catalog', 'query']),
  tool('pdf', 'Lire une page du PDF explicitement désigné par /hre pdf "fichier.pdf"', { page: integer(1, 10000) }, ['page']),
  tool('history', 'Les 30 derniers calculs et documents du projet'),
  tool('read', 'Relire une expérience et vérifier son empreinte', { id }, ['id']),
  tool('repeat', 'Recalculer une expérience locale avec ses paramètres et comparer les sorties', { id }, ['id']),
  tool('notebook', 'Générer le JSON Jupyter reproductible d’un calcul HRE local, à enregistrer en .ipynb via les outils IDE autorisés', { id }, ['id']),
];
function validate(name, args) {
  const schema = tools.find(t => t.name === name)?.inputSchema;
  if (!schema || !args || typeof args !== 'object' || Array.isArray(args)) throw Error('Appel HRE inconnu');
  for (const key of schema.required) if (!Object.hasOwn(args, key)) throw Error('Paramètre requis : ' + key);
  for (const [key, v] of Object.entries(args)) {
    const s = schema.properties[key];
    if (!Object.hasOwn(schema.properties, key) ||
        (s.type === 'integer' ? !Number.isInteger(v) || v < s.minimum || v > s.maximum :
          s.type === 'number' ? !Number.isFinite(v) :
            typeof v !== 'string' || (s.pattern && !new RegExp(s.pattern).test(v)) || (s.enum && !s.enum.includes(v)))) {
      throw Error('Paramètre invalide : ' + key);
    }
  }
}

function calculate(name, args, signal) {
  if (!path.isAbsolute(python) || !fs.existsSync(python)) throw Error('Python HRE absent. Voir docs/HRE.md ou définir ZAALIS_HRE_PYTHON.');
  const env = { OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' };
  for (const key of ['SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'PATH', 'ZAALIS_QE_PW', 'ZAALIS_QE_H_UPF']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise((resolve, reject) => {
    const child = execFile(python, ['-I', '-X', 'utf8', '-c', worker],
      { signal, env, cwd: path.dirname(python), windowsHide: true, timeout: name === 'qe' ? 110000 : 45000, maxBuffer: 512000 },
      (err, stdout, stderr) => {
        try {
          const result = JSON.parse(stdout);
          if (result.error || err) reject(Error(result.error || err.message));
          else resolve(result);
        } catch { reject(Error(stderr.slice(-450) || err?.message || 'Réponse Python invalide')); }
      });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ name, args }));
  });
}

async function search({ catalog, query }, signal) {
  const q = encodeURIComponent(query);
  const url = {
    crossref: 'https://api.crossref.org/works?rows=5&select=title,DOI,URL,published&query=' + q,
    europepmc: 'https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&pageSize=5&query=' + q,
    openalex: 'https://api.openalex.org/works?per_page=5&select=id,title,doi,publication_year&search=' + q,
    arxiv: 'https://export.arxiv.org/api/query?max_results=5&search_query=all:' + q,
  }[catalog];
  const response = await new Promise((resolve, reject) => {
    const ca = tls.getCACertificates ? [...tls.rootCertificates, ...tls.getCACertificates('system')] : undefined;
    https.get(url, { ca, signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      headers: { 'User-Agent': 'Zaalis-HRE/1.0' } }, resolve).once('error', reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw Error(catalog + ' HTTP ' + response.statusCode);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response) {
    if ((length += chunk.length) > 1000000) throw Error('Réponse trop longue');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString();
  const data = catalog === 'arxiv' ? null : JSON.parse(raw);
  const items = catalog === 'arxiv' ? [...raw.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, xml]) => ({
    title: xml.match(/<title>([\s\S]*?)<\/title>/)?.[1], id: xml.match(/<id>(.*?)<\/id>/)?.[1],
  })) : data.message?.items || data.resultList?.result || data.results;
  return { url, publications: items.slice(0, 5).map(x => ({
    title: String(x.title || '').slice(0, 400), year: x.publication_year || x.pubYear || x.published?.['date-parts']?.[0]?.[0],
    doi: x.DOI || x.doi, link: x.URL || (x.source ? 'https://europepmc.org/article/' + x.source + '/' + x.id : x.id),
  })) };
}

function createEngine({ dataDir, user, root, pdf, emit = () => {}, signal = new AbortController().signal }) {
  const directory = path.join(dataDir, 'hre', hash(JSON.stringify([user, path.resolve(root)])));
  const file = key => path.join(directory, key + '.json');
  function read(key) {
    const { record, sha256 } = JSON.parse(fs.readFileSync(file(key), 'utf8'));
    if (record.id !== key || hash(JSON.stringify(record)) !== sha256) throw Error('Empreinte invalide');
    return { ...record, sha256 };
  }
  let active = 0;
  async function run(name, args = {}) {
    // Some local model templates stringify even integer arguments. Only accept
    // canonical decimal strings, then apply the same bounds as numeric inputs.
    if (name === 'qe' && args && typeof args === 'object' && !Array.isArray(args)) {
      args = Object.fromEntries(Object.entries(args).map(([k,v]) =>
        [k, typeof v === 'string' && /^[1-9][0-9]{0,2}$/.test(v) ? Number(v) : v]));
    }
    validate(name, args);
    signal.throwIfAborted();
    if (name === 'history') {
      if (!fs.existsSync(directory)) return [];
      return fs.readdirSync(directory).filter(f => /^[a-f0-9-]{36}\.json$/.test(f))
        .map(f => ({ id: f.slice(0, -5), time: fs.statSync(path.join(directory, f)).mtimeMs }))
        .sort((a, b) => b.time - a.time).slice(0, 30).map(entry => {
          const { id, name, args, date } = read(entry.id);
          return { id, name, args, date };
        });
    }
    if (name === 'read') return read(args.id);
    if (name === 'notebook') {
      const record = read(args.id);
      if (!['atom','radial','molecule','symbolic','vibration','convert','qe'].includes(record.name)) throw Error('Calcul local requis');
      validate(record.name, record.args);
      const request = Buffer.from(JSON.stringify({name:record.name, args:record.args})).toString('base64');
      const source = [
        'import base64, json, hashlib, subprocess, sys, pathlib',
        'worker = pathlib.Path("src/hre/worker.py")',
        'code = worker.read_text(encoding="utf-8")',
        'if hashlib.sha256(code.encode()).hexdigest() != "' + record.worker + '": raise ValueError("Worker version")',
        'data = base64.b64decode("' + request + '")',
        'result = json.loads(subprocess.check_output([sys.executable, "-I", str(worker)], input=data))',
        'print({k:v for k,v in result.items() if k != "plot"})',
        'if "plot" in result:',
        '    import matplotlib.pyplot as plt',
        '    p = result["plot"]',
        '    plt.plot(*zip(*p["points"]))',
        '    plt.xlabel(p["x"]); plt.ylabel(p["y"]); plt.show()',
      ].join('\n');
      return { nbformat:4, nbformat_minor:4, metadata:{}, cells:[
        {cell_type:'markdown',metadata:{},source:'HRE · ' + record.id + ' · SHA256 ' + record.sha256 + ' · Exécuter depuis la racine du dépôt Zaalis avec le noyau HRE.'},
        {cell_type:'code',metadata:{},source,execution_count:null,outputs:[]},
      ] };
    }
    let previous;
    if (name === 'repeat') {
      previous = read(args.id);
      if (['search', 'pdf', 'history', 'read', 'repeat'].includes(previous.name)) throw Error('Recalcul local uniquement');
      ({ name, args } = previous);
      validate(name, args);
    }
    if (active >= 5) throw Error('Cinq calculs sont déjà actifs');
    active++;
    const key = randomUUID();
    try {
      emit({ type: 'hre_preview', id: key, name, phase: 'running' });
      let input = args;
      if (name === 'pdf') {
        if (!pdf || !/\.pdf$/i.test(pdf) || path.isAbsolute(pdf) || pdf.includes(':')) throw Error('Indiquez /hre pdf "document.pdf" dans le projet');
        const base = fs.realpathSync(root);
        const target = fs.realpathSync(path.resolve(base, pdf));
        const rel = path.relative(base, target);
        const stat = fs.statSync(target);
        if (rel.startsWith('..') || path.isAbsolute(rel) || !stat.isFile() || stat.size > 8000000) throw Error('PDF hors projet ou trop volumineux');
        const bytes = fs.readFileSync(target);
        input = { ...args, data: bytes.toString('base64') };
        args = { ...args, file: rel, sha256: hash(bytes) };
      }
      const result = name === 'search' ? await search(args, signal) : await calculate(name, input, signal);
      signal.throwIfAborted();
      const record = { id: key, date: new Date().toISOString(), name, args, worker: hash(worker), result };
      if (previous) {
        const stable = value => JSON.stringify(value, (k,v) => k === 'stdout' ? undefined : v);
        record.repeat = { id: previous.id, identical: stable(previous.result) === stable(result) };
      }
      const sha256 = hash(JSON.stringify(record));
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file(key), JSON.stringify({ record, sha256 }, null, 2), { flag: 'wx', mode: 0o600 });
      const qe = name === 'qe' ? { energy: result.energy_Ry, distance: result.distance_pm, cutoff: result.cutoff_ry,
        cell: result.cell_bohr, program: result.program, pseudo: result.pseudo_sha256 } : undefined;
      emit({ type: 'hre_preview', id: key, name, phase: 'done', plot: result.plot, checks: result.checks, qe, sha256 });
      return { ...record, sha256 };
    } catch (error) {
      emit({ type: 'hre_preview', id: key, name, phase: 'error', error: error.message });
      throw error;
    } finally { active--; }
  }
  return { run, directory };
}
module.exports = { createEngine, tools };
