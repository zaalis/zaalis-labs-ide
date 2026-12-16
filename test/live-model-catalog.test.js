'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLiveCatalog, quantGroups, recommendQuant, splitParts, isContinuationPart, parseOllamaLibrary, parseOllamaTags } = require('../src/services/live-model-catalog');

test('a split model is one choice with the sum of its parts', () => {
  const quants = quantGroups([
    { rfilename: 'mmproj-F16.gguf', size: 900 },
    { rfilename: 'Big-Q4_K_M-00002-of-00002.gguf', size: 30 },
    { rfilename: 'Big-Q4_K_M-00001-of-00002.gguf', size: 50 },
    { rfilename: 'Big-Q8_0.gguf', size: 200 },
    { rfilename: 'Big-Q6_K-00001-of-00003.gguf', size: 40 }, // unfinished upload
    { rfilename: 'README.md', size: 1 },
  ]);
  assert.deepEqual(quants.map((q) => [q.quant, q.size, q.file]), [
    ['Q4_K_M', 80, 'Big-Q4_K_M-00001-of-00002.gguf'],
    ['Q8_0', 200, 'Big-Q8_0.gguf'],
  ]);
  assert.equal(recommendQuant(quants).quant, 'Q4_K_M');
  assert.deepEqual(splitParts('d/Big-Q4_K_M-00001-of-00002.gguf'), ['d/Big-Q4_K_M-00001-of-00002.gguf', 'd/Big-Q4_K_M-00002-of-00002.gguf']);
  assert.equal(isContinuationPart('Big-Q4_K_M-00002-of-00002.gguf'), true);
  assert.equal(isContinuationPart('Big-Q4_K_M-00001-of-00002.gguf'), false);
});

const libraryPage = `<ul><li class="x"><a href="/library/qwen3"><h2>qwen3</h2>
  <p class="max-w-lg break-words">Qwen&#39;s latest &amp; greatest.</p>
  <span  class="inline-flex items-center text-indigo-600">tools</span>
  <span  class="inline-flex items-center text-blue-600">8b</span>
  <span >1.2M</span> <span class="hidden">&nbsp;Pulls</span>
  <span class="hidden">Updated&nbsp;</span> <span >2 weeks ago</span></a></li>
  <li class="x"><a href="/library/nomic-embed-text"><span class="inline-flex text-indigo-600">embedding</span></a></li></ul>`;

test('the Ollama library page is read, embedding models left out', () => {
  assert.deepEqual(parseOllamaLibrary(libraryPage), [{
    name: 'qwen3', description: "Qwen's latest & greatest.", capabilities: ['tools'], sizes: ['8b'], pulls: '1.2M', updated: '2 weeks ago',
  }]);
  const tags = parseOllamaTags('<a href="/library/qwen3:8b" class="md:hidden x"><span>abc</span> • 5.2GB • 40K context window</a>'
    + '<a href="/library/qwen3:cloud" class="md:hidden x">remote</a>', 'qwen3');
  assert.deepEqual(tags, [{ tag: '8b', size: 5.2e9, context: '40K' }]);
});

test('an unreachable site keeps serving the last list, marked as stale', async () => {
  let down = false;
  let clock = 1;
  const catalog = createLiveCatalog({
    now: () => clock,
    fetchImpl: async () => (down ? { ok: false, status: 503 } : { ok: true, text: async () => libraryPage }),
  });
  assert.equal((await catalog.ollama()).stale, false);
  down = true;
  clock += 60 * 60 * 1000;
  const later = await catalog.ollama();
  assert.equal(later.stale, true);
  assert.equal(later.popular[0].name, 'qwen3');
  await assert.rejects(catalog.ggufFiles('not a repo'), /invalide/);
});
