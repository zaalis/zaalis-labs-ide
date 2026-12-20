'use strict';

// Automatic switch when the Claude subscription hits its limit.
// Opt-in: nothing happens unless the user turned it on in Settings. With no
// model chosen, a subscription-type provider is preferred, then an API key.

const LIMIT_CODES = new Set(['rate_limited', 'no_credit']);
const clean = (value) => String(value || '').slice(0, 120);

// Only "limit reached" failures switch; a sign-in or install problem must be seen.
function shouldFallback(error) {
  return !!error && LIMIT_CODES.has(String(error.code || ''));
}

function normalize(setting) {
  const raw = setting && typeof setting === 'object' ? setting : {};
  return { enabled: raw.enabled === true, mode: raw.mode === 'custom' ? 'custom' : 'auto', provider: clean(raw.provider), model: clean(raw.model) };
}

// Providers able to take over: configured, not the subscription that hit its
// limit (Claude by default), not a local server.
function candidates(providers, self = 'claude-code') {
  return (Array.isArray(providers) ? providers : []).filter((entry) => entry && entry.configured && entry.id !== self && !(self === 'claude-code' && entry.claudeCode) && !entry.local && !entry.keyless && Array.isArray(entry.models) && entry.models.length);
}
const isSubscription = (entry) => !!(entry.oauth || entry.vertex || entry.subscription);

// -> { id, label, model, kind: 'subscription'|'api', auto } or null.
function pickFallback(providers, setting, self = 'claude-code') {
  const wanted = normalize(setting);
  if (!wanted.enabled) return null;
  const list = candidates(providers, self);
  if (wanted.mode === 'custom' && wanted.provider) {
    const entry = list.find((item) => item.id === wanted.provider);
    if (entry) return { id: entry.id, label: entry.label, model: wanted.model || entry.models[0], kind: isSubscription(entry) ? 'subscription' : 'api', auto: false };
  }
  const entry = list.find(isSubscription) || list.find((item) => item.key && item.key.set);
  return entry ? { id: entry.id, label: entry.label, model: entry.models[0], kind: isSubscription(entry) ? 'subscription' : 'api', auto: true } : null;
}

module.exports = { shouldFallback, normalize, candidates, pickFallback, LIMIT_CODES };
