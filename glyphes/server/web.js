'use strict';
// Web search (DuckDuckGo HTML page, no key) and page reading for the Glyphs.
// The address a name resolves to is checked by the connection itself, so a
// name cannot answer "public" to the check and "internal" to the request.
const dns = require('node:dns');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT = 15000;

// Two lists: in a single one, Node also applies the IPv4-mapped rule to every IPv4 address.
const blocked4 = new net.BlockList(), blocked6 = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) blocked4.addSubnet(ip, bits, 'ipv4');
// Loopback, unspecified, IPv4 carried in IPv6 (mapped, compatible, NAT64, 6to4, Teredo), local, multicast.
for (const [ip, bits] of [['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 32], ['2001::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 9], ['ff00::', 8]]) blocked6.addSubnet(ip, bits, 'ipv6');
function privateAddress(raw) {
  const ip = String(raw).replace(/^\[|\]$/g, '').split('%')[0];
  const version = net.isIP(ip);
  if (!version) return true;
  const mapped = version === 6 && ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return privateAddress(mapped[1]);
  return version === 4 ? blocked4.check(ip, 'ipv4') : blocked6.check(ip, 'ipv6');
}
const refused = () => new Error('Adresse interne refusée.');
function checkUrl(url) {
  const u = new URL(url);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Adresse non web refusée.');
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (/^(localhost|metadata)$/i.test(host) || /\.(internal|localhost|local)$/i.test(host)) throw refused();
  if (net.isIP(host) && privateAddress(host)) throw refused();
  return { u, host };
}
async function assertPublic(url) {
  const { u, host } = checkUrl(url);
  if (net.isIP(host)) return u;
  const addresses = await dns.promises.lookup(host, { all: true });
  if (!addresses.length || addresses.some(a => privateAddress(a.address))) throw refused();
  return u;
}
// Used by the socket: only checked addresses can be connected to.
function publicLookup(host, options, callback) {
  dns.lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some(a => privateAddress(a.address))) return callback(refused());
    return options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);
  });
}
function decodeBody(buffer, encoding, type) {
  const options = { maxOutputLength: MAX_BYTES * 4 };
  let body = buffer;
  if (/gzip|deflate/.test(encoding)) body = zlib.unzipSync(buffer, { ...options, finishFlush: zlib.constants.Z_SYNC_FLUSH });
  else if (/br/.test(encoding)) body = zlib.brotliDecompressSync(buffer, { ...options, finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH });
  const charset = (type.match(/charset=["']?([\w-]+)/i) || body.subarray(0, 2048).toString('latin1').match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1] || 'utf-8';
  try { return new TextDecoder(charset).decode(body); } catch { return new TextDecoder().decode(body); }
}
function request(url, headers) {
  const { u } = checkUrl(url);
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(TIMEOUT);
    const req = (u.protocol === 'https:' ? https : http).get(u, { lookup: publicLookup, signal, agent: false,
      headers: { 'User-Agent': UA, 'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.7', 'Accept-Encoding': 'gzip, br', ...headers } }, (res) => {
      const status = res.statusCode, type = String(res.headers['content-type'] || ''), location = res.headers.location;
      if (status >= 300 && status < 400 && location) { res.destroy(); return resolve({ status, location }); }
      const chunks = []; let size = 0, done = false;
      const end = () => {
        if (done) return;
        done = true;
        try { resolve({ status, type, text: decodeBody(Buffer.concat(chunks), String(res.headers['content-encoding'] || ''), type) }); }
        catch { reject(new Error('Page illisible.')); }
      };
      // A page beyond the limit is read up to it, then the connection is closed.
      res.on('data', (chunk) => { chunks.push(chunk); size += chunk.length; if (size >= MAX_BYTES) { end(); res.destroy(); } });
      res.on('end', end);
      res.on('error', (error) => { if (!done) reject(error); });
      return undefined;
    });
    req.on('error', (error) => reject(signal.aborted ? new Error('Le site met trop de temps à répondre.') : error));
  });
}
async function safeFetch(url, headers = {}, hops = 4) {
  let current = url;
  for (let i = 0; i <= hops; i++) {
    const response = await request(current, headers);
    if (!response.location) return response;
    current = new URL(response.location, current).toString();
  }
  throw new Error('Trop de redirections.');
}
const decode = (s) => String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const strip = (s) => decode(String(s || '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

async function search(query, max = 6) {
  const { text: html } = await safeFetch('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query), { Accept: 'text/html' });
  const out = [], seen = new Set();
  const re = /<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < max) {
    let url = decode(m[1]);
    try { const u = new URL(url, 'https://duckduckgo.com'); url = u.searchParams.get('uddg') || u.toString(); } catch { continue; }
    if (!/^https?:\/\//.test(url) || /duckduckgo\.com/.test(new URL(url).hostname) || /[?&]ad_(provider|domain)=/.test(url) || seen.has(url)) continue;
    seen.add(url);
    const tail = html.slice(re.lastIndex, re.lastIndex + 1500);
    const sn = tail.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/i);
    out.push({ title: strip(m[2]).slice(0, 160), url, site: new URL(url).hostname.replace(/^www\./, ''), snippet: sn ? strip(sn[1]).slice(0, 300) : '' });
  }
  return out;
}
async function read(url) {
  const response = await safeFetch(url, { Accept: 'text/html,text/plain;q=0.9' });
  if (response.status >= 400) return { url, error: `Le site a répondu avec l’erreur ${response.status}.` };
  if (!/text\/|json|xml/.test(response.type)) return { url, error: `Contenu non textuel (${response.type || 'inconnu'}).` };
  const raw = response.text.slice(0, 600000);
  const title = strip((raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
  const text = strip(raw.replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, ' ').replace(/<\/(p|div|li|h\d|br|tr)>/gi, '\n'));
  return { url, title, text: text.slice(0, 9000) };
}

module.exports = { search, read, assertPublic, privateAddress, publicLookup };
