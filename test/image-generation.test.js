'use strict';
// The pictures of the chat and of the agents' tool, without the network.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const server = path.join(__dirname, '../src/app/server');
const state = { account: false, key: '', calls: [], answers: [] };
const stub = (name, exports) => { const id = path.join(server, name); require.cache[id] = { id, filename: id, loaded: true, exports }; };
stub('accounts.js', { userApiKeys: () => ({ grok: state.key }) });
stub('account-sessions.js', { accountSession: () => (state.account ? {} : null), withAccountToken: (_user, _provider, call) => call('jeton') });
const { generateGrokImage, imageProvider, imageToolAction, isGrokImageRequest } = require('../src/app/server/image-generation');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]).toString('base64');
const user = { id: 'u' };
const ok = { status: 200, body: { data: [{ b64_json: JPEG }] } };

test.beforeEach((t) => {
  Object.assign(state, { account: false, key: '', calls: [], answers: [ok] });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    state.calls.push({ url, headers: options.headers, body: JSON.parse(options.body) });
    const { status, body } = state.answers.shift();
    return new Response(JSON.stringify(body), { status });
  });
});

test('the tool needs an account or a key, and prefers the subscription', async () => {
  assert.equal(imageProvider(user), '');
  await assert.rejects(imageToolAction(user, { prompt: 'x' }), /Aucun compte/);
  state.key = 'cle'; assert.equal(imageProvider(user), 'grok');
  state.account = true; assert.equal(imageProvider(user), 'compat:xai-sub');
  assert.equal(state.calls.length, 0);
});

test('a new picture, one transformed, several combined', async () => {
  state.key = 'cle'; state.answers = [ok, ok, ok];
  const source = `data:image/jpeg;base64,${JPEG}`;
  assert.deepEqual(await imageToolAction(user, { prompt: 'un chat', ratio: '16:9' }), { b64: JPEG, mime: 'image/jpeg' });
  await imageToolAction(user, { prompt: 'en bleu', ratio: '16:9', sources: [source] });
  await imageToolAction(user, { prompt: 'ensemble', sources: [source, source] });
  const [made, edited, combined] = state.calls;
  assert.match(made.url, /\/images\/generations$/); assert.equal(made.body.aspect_ratio, '16:9'); assert.equal(made.headers.Authorization, 'Bearer cle');
  assert.match(edited.url, /\/images\/edits$/); assert.deepEqual(edited.body.image, { url: source }); assert.ok(!('aspect_ratio' in edited.body));
  assert.equal(combined.body.images.length, 2); assert.equal(combined.body.aspect_ratio, 'auto');
});

test('what the tool sends is checked before any quota is spent', async () => {
  state.key = 'cle';
  for (const body of [{}, { prompt: 'x', ratio: '5:1' }, { prompt: 'x', sources: ['http://exemple.fr/a.png'] }, { prompt: 'x', sources: Array(4).fill(`data:image/png;base64,${JPEG}`) }]) {
    await assert.rejects(imageToolAction(user, body), { status: 400 });
  }
  assert.equal(state.calls.length, 0);
});

test('a token refused by the public address goes through the one of the subscription', async () => {
  state.account = true; state.answers = [{ status: 403, body: { error: 'non' } }, ok];
  await imageToolAction(user, { prompt: 'x' });
  assert.equal(state.calls.length, 2); assert.match(state.calls[1].url, /cli-chat-proxy/);
});

test('the chat still answers with the picture itself', async () => {
  assert.ok(isGrokImageRequest('grok', 'grok-imagine-image')); assert.ok(!isGrokImageRequest('grok', 'grok-4'));
  state.key = 'cle';
  const text = await generateGrokImage(user, { model: 'grok', submodel: 'grok-imagine-image', message: 'un [chat]\n\n[STYLE] court' });
  assert.equal(text, `![un  chat](data:image/jpeg;base64,${JPEG})`);
  assert.deepEqual(state.calls[0].body, { prompt: 'un [chat]', model: 'grok-imagine-image', n: 1, response_format: 'b64_json' });
});
