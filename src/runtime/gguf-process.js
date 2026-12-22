'use strict';

// One llama-server process: started on a free port, watched until it answers,
// and, when it gives up, able to say why.
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');

const PORT = 8091;
const canListen = (port) => new Promise((resolve) => {
  const probe = net.createServer();
  probe.once('error', () => resolve(0));
  probe.listen({ host: '127.0.0.1', port, exclusive: true }, () => { const { port: found } = /** @type {net.AddressInfo} */ (probe.address()); probe.close(() => resolve(found)); });
});
// Another program (or another Zaalis) may hold the usual port: its answers must
// never be taken for those of the model asked for.
const freePort = async (wanted = PORT) => (await canListen(wanted)) || canListen(0);

// `retry`: worth another try on the processor.
function explain(log, code) {
  const architecture = /unknown model architecture: '([^']+)'/i.exec(log)?.[1];
  if (architecture) return { message: `Ce modèle est trop récent pour le moteur GGUF de Zaalis (architecture « ${architecture} »). Choisissez-en un autre, ou installez-le avec Ollama.`, retry: false };
  if (/invalid magic|not within (?:the )?file bounds|file is corrupt|corrupted or incomplete|failed to read (?:magic|key|tensor)/i.test(log)) return { message: 'Le fichier du modèle est abîmé ou incomplet : supprimez-le, puis installez-le à nouveau.', retry: false };
  if (/out of memory|unable to allocate|failed to allocate|ErrorOutOfDeviceMemory|bad_alloc|insufficient memory/i.test(log)) return { message: 'Pas assez de mémoire pour ce modèle : réduisez le contexte ou les couches GPU, ou choisissez une version plus légère.', retry: true };
  // 0xC0000135 / 0xC000007B : Windows did not find a library the program needs.
  if ([3221225781, -1073741515, 3221225595, -1073741701].includes(code)) return { message: 'Il manque un composant Windows au moteur : installez « Microsoft Visual C++ Redistributable 2015-2022 (x64) », puis réessayez.', retry: true };
  if ([3221225501, -1073741795].includes(code) || /illegal instruction/i.test(log)) return { message: 'Le processeur de ce PC ne prend pas en charge ce moteur.', retry: true };
  const lines = log.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const telling = lines.filter((line) => /error|fail|unable|invalid/i.test(line)).slice(-2);
  return { message: `Le moteur GGUF s’est arrêté${code ? ` (code ${code})` : ''}. ${(telling.length ? telling : lines.slice(-2)).join(' · ').slice(0, 400)}`.trim(), retry: true };
}

/** @returns {Promise<{ port: number, process: import('node:child_process').ChildProcess, stop: () => Promise<void> }>} */
async function start(exe, args, { timeoutMs = 180_000, wantedPort = PORT, env = process.env } = {}) {
  const port = await freePort(wantedPort);
  const child = spawn(exe, [...args, '--host', '127.0.0.1', '--port', String(port)], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], cwd: path.dirname(exe), env });
  let log = '', ended = false;
  child.stderr.on('data', (chunk) => { log = (log + chunk).slice(-16_000); });
  const end = new Promise((resolve) => {
    child.once('error', (error) => { ended = true; resolve({ message: `Le moteur GGUF n’a pas pu démarrer (${/** @type {any} */ (error).code || error.message}).`, retry: true }); });
    child.once('close', (code) => { ended = true; resolve(explain(log, code)); });
  });
  const stop = async () => {
    if (ended) return;
    child.kill();
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
    await end; clearTimeout(timer);
  };
  const healthy = (async () => {
    const limit = Date.now() + timeoutMs;
    while (!ended && Date.now() < limit) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) })).ok) return null; } catch { /* still loading */ }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return { message: 'Le moteur GGUF n’a pas fini de charger ce modèle à temps : il est sans doute trop lourd pour ce PC.', retry: false };
  })();
  const failed = /** @type {any} */ (await Promise.race([end, healthy]));
  if (failed) { await stop(); throw Object.assign(new Error(failed.message), { retry: failed.retry }); }
  return { port, process: child, stop };
}

module.exports = { PORT, explain, freePort, start };
