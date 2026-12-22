// @ts-check
'use strict';

// Who may talk to the local server, beyond "the connection comes from this PC".
//
// A web page open in the user's browser also connects from 127.0.0.1. Two
// headers tell it apart from the IDE itself: `Host` (a DNS-rebinding page
// reaches us under its own domain name) and `Origin` (sent by browsers on
// cross-site POSTs, including plain HTML forms).

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function hostName(value) {
  const match = /^(\[[0-9a-fA-F:]+\]|[^:\s/]+)(:\d{1,5})?$/.exec(String(value || '').trim());
  return match ? match[1].toLowerCase() : '';
}

function localHost(value) {
  return LOCAL_HOSTS.has(hostName(value));
}

// The IDE's own pages and the local companions that are not web sites.
function localOrigin(value) {
  if (!value) return true; // navigations, native clients, same-origin GETs
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol === 'chrome-extension:' || url.protocol === 'moz-extension:') return true;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const name = url.hostname.toLowerCase();
  return LOCAL_HOSTS.has(name) || name === '::1';
}

// Returns the reason to refuse, or '' to let the request through. A companion
// that proves it knows a shared secret is not a web page: browsers cannot send
// its custom header across origins.
function refusal(headers, { trusted = false } = {}) {
  if (!localHost(headers.host)) return 'host';
  if (!trusted && !localOrigin(headers.origin)) return 'origin';
  return '';
}

// Failed-password throttle, kept in memory: a restart clears it, which needs
// access to the PC anyway.
function createLoginLimiter({ limit = 8, windowMs = 5 * 60_000, now = Date.now } = {}) {
  const failures = new Map();
  const recent = (key) => (failures.get(key) || []).filter((at) => now() - at < windowMs);
  return {
    // Seconds to wait, 0 when another attempt is allowed.
    retryAfter(key) {
      const list = recent(key);
      return list.length < limit ? 0 : Math.ceil((list[0] + windowMs - now()) / 1000);
    },
    fail(key) {
      if (failures.size > 1000) failures.clear();
      failures.set(key, [...recent(key), now()].slice(-limit));
    },
    success(key) { failures.delete(key); },
  };
}

module.exports = { localHost, localOrigin, refusal, createLoginLimiter };
