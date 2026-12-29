// @ts-check
'use strict';

// Pictures made by xAI's image models, for the chat and for the agents'
// `image_generate` tool. The account or the key stays in this process.

const accountSubscriptions = require('../../accounts/account-subscriptions');
const { userApiKeys } = require('./accounts');
const { accountSession, withAccountToken } = require('./account-sessions');

const TOOL_MODEL = 'grok-imagine-image-quality';
const RATIOS = ['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'];
const MAX_SOURCES = 3;

// xAI image models (grok-imagine-image, grok-imagine-image-2.0, grok-2-image…)
// only exist on /images/*: the chat endpoints reject them outright.
function isGrokImageRequest(model, submodel) {
  const provider = String(model || '');
  if (provider !== 'grok' && provider !== 'compat:xai-sub') return false;
  return /grok-imagine-image|grok-[\w.]*-image(?:$|[-.])/i.test(String(submodel || ''));
}

/** Which source of pictures this user has: the subscription first, already paid. */
function imageProvider(user) {
  if (accountSession(user, 'xai')) return 'compat:xai-sub';
  return userApiKeys(user).grok ? 'grok' : '';
}

/**
 * @param {any} user
 * @param {{ provider: string, model: string, prompt: string, ratio?: string, sources?: string[] }} request
 * @returns {Promise<{ b64: string, mime: string }>}
 */
async function generateImage(user, { provider, model, prompt, ratio, sources = [] }) {
  const route = sources.length ? '/images/edits' : '/images/generations';
  const payload = JSON.stringify({
    prompt, model, n: 1, response_format: 'b64_json',
    // A single source gives its own proportions.
    ...(ratio && sources.length !== 1 ? { aspect_ratio: ratio } : {}),
    ...(sources.length === 1 ? { image: { url: sources[0] } } : {}),
    ...(sources.length > 1 ? { images: sources.map((url) => ({ url })) } : {}),
  });
  const call = async (url, headers) => {
    const answer = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: payload, signal: AbortSignal.timeout(180000) });
    const raw = await answer.text().catch(() => '');
    if (!answer.ok) throw Object.assign(new Error(accountSubscriptions.xaiDetail(raw) || `xAI : HTTP ${answer.status}`), { status: answer.status });
    try { return JSON.parse(raw); } catch { throw Object.assign(new Error('Réponse image xAI invalide.'), { status: 502 }); }
  };
  let data;
  if (provider === 'grok') {
    const key = userApiKeys(user).grok;
    if (!key) throw Object.assign(new Error('[Grok] Aucune clé API xAI configurée (Paramètres › Clés API).'), { status: 400 });
    data = await call(accountSubscriptions.XAI_API + route, { Authorization: `Bearer ${key}` });
  } else {
    data = await withAccountToken(user.id, 'xai', async (token) => {
      try {
        return await call(accountSubscriptions.XAI_API + route, { Authorization: `Bearer ${token}` });
      } catch (error) {
        // Some subscription tokens are only honoured by the CLI proxy.
        if (![400, 401, 403, 404].includes(error.status)) throw error;
        try {
          return await call(accountSubscriptions.XAI_PROXY + route, {
            Authorization: `Bearer ${token}`, 'X-XAI-Token-Auth': 'xai-grok-cli', 'x-grok-model-override': model,
          });
        } catch (proxyError) {
          if (proxyError.status === 401) throw proxyError;
          throw error;
        }
      }
    });
  }
  const item = data && Array.isArray(data.data) ? data.data[0] : null;
  let b64 = item && item.b64_json;
  let mime = 'image/png';
  if (!b64 && item && item.url) {
    const image = await fetch(item.url, { signal: AbortSignal.timeout(60000) });
    if (!image.ok) throw Object.assign(new Error(`Téléchargement de l'image impossible (HTTP ${image.status}).`), { status: 502 });
    mime = (image.headers.get('content-type') || mime).split(';')[0];
    b64 = Buffer.from(await image.arrayBuffer()).toString('base64');
  }
  if (!b64) throw Object.assign(new Error("Aucune image n'a été générée par l'API xAI."), { status: 502 });
  if (/^\/9j\//.test(b64)) mime = 'image/jpeg';
  return { b64, mime };
}

/** The chat: the answer is the picture itself. */
async function generateGrokImage(user, body) {
  // The composer appends chat-only hints (/fast, /deep) that mean nothing to an image model.
  const prompt = String(body.message || '').replace(/\n+\[STYLE\][^\n]*/g, '').trim();
  const { b64, mime } = await generateImage(user, { provider: body.model, model: String(body.submodel), prompt });
  const title = prompt.replace(/[[\]()\r\n]+/g, ' ').trim().slice(0, 120);
  return `![${title}](data:${mime};base64,${b64})`;
}

/** The agents' tool: the Rust core reads the sources and writes the file. */
async function imageToolAction(user, body) {
  const bad = (message) => Object.assign(new Error(message), { status: 400 });
  const prompt = String(body.prompt || '').trim();
  const ratio = String(body.ratio || 'auto');
  const sources = Array.isArray(body.sources) ? body.sources.map(String) : [];
  if (!prompt || prompt.length > 8000) throw bad('prompt : 1 à 8000 caractères.');
  if (!RATIOS.includes(ratio)) throw bad(`ratio : ${RATIOS.join(', ')}.`);
  if (sources.length > MAX_SOURCES || sources.some((url) => !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(url))) throw bad(`sources : ${MAX_SOURCES} images au plus.`);
  const provider = imageProvider(user);
  if (!provider) throw bad('Aucun compte ni clé xAI : l’utilisateur peut en connecter un dans Paramètres.');
  return generateImage(user, { provider, model: TOOL_MODEL, prompt, ratio, sources });
}

module.exports = { generateGrokImage, imageProvider, imageToolAction, isGrokImageRequest };
