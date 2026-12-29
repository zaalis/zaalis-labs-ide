// @ts-check
'use strict';

// Hands the Mac assistant to the Mac over the local network: a server of its
// own, for this one file, with a code in the address. It has nothing to do
// with the server of the IDE, which stays closed to the network.

const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const { localAddresses } = require('./mdns');
const links = require('./links');

const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // none that look alike
const NAME = 'Zaalis-Assistant.zip';
const TEN_MINUTES = 10 * 60000, WRONG = 20;
const local = (address) => /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);
// The address of the cable first: it is the one the Mac should be given.
function linkFirst(addresses) {
  const order = links.cards().map((card) => card.address);
  const place = (address) => (order.includes(address) ? order.indexOf(address) : order.length);
  return [...addresses].sort((a, b) => place(a) - place(b));
}
const newCode = () => Array.from({ length: 8 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join('');
const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());

class AssistantServer {
  /** @param {{ file: string, addresses?: string[], lifetime?: number, changed?: () => void }} options */
  constructor({ file, addresses = linkFirst(localAddresses().filter(local)), lifetime = TEN_MINUTES, changed = () => {} }) {
    this.file = file; this.addresses = addresses; this.lifetime = lifetime; this.changed = changed;
    this.servers = []; this.urls = []; this.code = newCode(); this.wrong = 0; this.sent = false; this.closed = false; this.expires = 0;
  }
  // Only the addresses of this PC on the local network, never all of them.
  async start() {
    let port = 0;
    for (const address of this.addresses) {
      const server = http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (request, response) => this.answer(request, response));
      server.maxConnections = 8;
      const listening = await new Promise((resolve) => { server.once('error', () => resolve(false)); server.listen(port, address, () => resolve(true)); });
      if (!listening) continue;
      server.on('error', () => {});
      port = /** @type {any} */ (server.address()).port;
      this.servers.push(server); this.urls.push(`http://${address}:${port}/${this.code}`);
    }
    if (this.closed) { for (const server of this.servers) server.close(); return this; }
    this.expires = Date.now() + this.lifetime;
    this.timer = setTimeout(() => this.stop(), this.lifetime); this.timer.unref?.();
    return this;
  }
  answer(request, response) {
    const end = (status) => { response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' }); response.end(status === 410 ? 'Ce lien a déjà servi. Demandez-en un nouveau dans Zaalis.' : ''); };
    const asked = String(request.url || '').split('?')[0].slice(1, 65);
    if (!same(asked.toUpperCase(), this.code)) {
      // What a browser asks for by itself is not an attempt.
      if (!/^(favicon\.ico|apple-touch-icon|robots\.txt)/.test(asked) && ++this.wrong >= WRONG) setImmediate(() => this.stop());
      return end(404);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return end(405);
    if (this.sent) return end(410);
    let size;
    try { size = fs.statSync(this.file).size; } catch { return end(404); }
    response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': size, 'Content-Disposition': `attachment; filename="${NAME}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Connection: 'close' });
    if (request.method === 'HEAD') return response.end();
    // Used once it has fully left: a cut download may be tried again. « close »
    // and not « finish »: a browser that has every byte may hang up first.
    const stream = fs.createReadStream(this.file);
    response.on('close', () => { stream.destroy(); if (stream.bytesRead >= size) { this.sent = true; this.changed(); } });
    stream.on('error', () => response.destroy()).pipe(response);
  }
  stop() {
    if (this.closed) return;
    this.closed = true; clearTimeout(this.timer);
    for (const server of this.servers) { server.close(); server.closeAllConnections?.(); }
    this.changed();
  }
}

module.exports = { AssistantServer, NAME };
