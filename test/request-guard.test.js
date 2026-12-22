'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { refusal, createLoginLimiter } = require('../src/app/request-guard');

test('only the IDE and its companions are accepted', () => {
  for (const host of ['localhost:3000', '127.0.0.1:3000', '[::1]:3000', 'localhost']) {
    assert.equal(refusal({ host }), '', host);
    assert.equal(refusal({ host, origin: 'http://localhost:3000' }), '');
  }
  assert.equal(refusal({ host: 'localhost:3000', origin: 'chrome-extension://abc' }), '');
});

test('a rebound domain or a foreign web page is refused', () => {
  for (const host of ['evil.example:3000', 'localhost.evil.example', '10.0.0.5:3000', '', 'a@localhost']) {
    assert.equal(refusal({ host }), 'host', host);
  }
  for (const origin of ['https://evil.example', 'null', 'http://localhost.evil.example', 'file://']) {
    assert.equal(refusal({ host: 'localhost:3000', origin }), 'origin', origin);
  }
  // A native companion holding the shared secret keeps its own origin…
  assert.equal(refusal({ host: '127.0.0.1:3000', origin: 'tauri://localhost' }, { trusted: true }), '');
  // …but never a foreign Host.
  assert.equal(refusal({ host: 'evil.example' }, { trusted: true }), 'host');
});

test('repeated wrong passwords are slowed down, then allowed again', () => {
  let clock = 0;
  const limiter = createLoginLimiter({ limit: 3, windowMs: 60_000, now: () => clock });
  for (let i = 0; i < 3; i++) { assert.equal(limiter.retryAfter('a@b.c'), 0); limiter.fail('a@b.c'); }
  assert.equal(limiter.retryAfter('a@b.c'), 60);
  assert.equal(limiter.retryAfter('other@b.c'), 0);
  clock = 60_001;
  assert.equal(limiter.retryAfter('a@b.c'), 0);
  limiter.fail('a@b.c'); limiter.success('a@b.c');
  assert.equal(limiter.retryAfter('a@b.c'), 0);
});
