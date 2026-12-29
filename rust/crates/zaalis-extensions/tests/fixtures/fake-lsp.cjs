'use strict';
// A language server for the tests: slow to load, sometimes refusing, and
// answering from the text it was last given.
const docs = new Map();
let input = Buffer.alloc(0), loading = true, refused = 0;
const send = (message) => {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message });
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
};
const places = (uri, word) => {
  const found = [];
  (docs.get(uri) || '').split('\n').forEach((text, line) => {
    for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
      found.push({ uri, range: { start: { line, character: at }, end: { line, character: at + word.length } } });
    }
  });
  return found;
};
const wordAt = ({ textDocument, position }) => {
  const line = (docs.get(textDocument.uri) || '').split('\n')[position.line] || '';
  const before = /[\p{L}\p{N}_]*$/u.exec(line.slice(0, position.character))[0];
  return before + /^[\p{L}\p{N}_]*/u.exec(line.slice(position.character))[0];
};
const publish = (uri) => {
  // Another spelling of the same address, as real servers do.
  const other = uri.replace(/^file:\/\/\/([A-Za-z]):/, (_, drive) => `file:///${drive.toLowerCase()}%3A`);
  setTimeout(() => send({ method: 'textDocument/publishDiagnostics', params: { uri: other, diagnostics: places(uri, 'ERREUR').map(({ range }) => ({ range, severity: 1, source: 'faux', message: 'mot interdit' })) } }), 50);
};
const handle = ({ id, method, params }) => {
  if (method === 'initialize') {
    if (process.argv.includes('--broken')) { process.stderr.write('composant absent\n'); process.exit(3); }
    return send({ id, result: { capabilities: { definitionProvider: true, referencesProvider: {}, hoverProvider: true, documentSymbolProvider: true, workspaceSymbolProvider: true } } });
  }
  if (method === 'initialized') {
    send({ id: 'cfg', method: 'workspace/configuration', params: { items: [{}, {}] } });
    send({ method: '$/progress', params: { token: 1, value: { kind: 'begin', title: 'index' } } });
    return setTimeout(() => { loading = false; send({ method: '$/progress', params: { token: 1, value: { kind: 'end' } } }); }, 700);
  }
  if (method === 'textDocument/didOpen') { docs.set(params.textDocument.uri, params.textDocument.text); return publish(params.textDocument.uri); }
  if (method === 'textDocument/didChange') { docs.set(params.textDocument.uri, params.contentChanges[0].text); return publish(params.textDocument.uri); }
  if (method === 'textDocument/didClose') return docs.delete(params.textDocument.uri);
  if (id === undefined || !method) return undefined;
  if (loading) return send({ id, error: { code: -32803, message: 'encore en lecture' } });
  if (method === 'textDocument/references') {
    if (refused++ < 2) return send({ id, error: { code: -32801, message: 'content modified' } });
    const word = wordAt(params);
    return send({ id, result: [...docs.keys()].flatMap((uri) => places(uri, word)) });
  }
  if (method === 'textDocument/definition') return send({ id, result: places(params.textDocument.uri, wordAt(params)).slice(0, 1).map(({ uri, range }) => ({ targetUri: uri, targetRange: range, targetSelectionRange: range })) });
  if (method === 'textDocument/hover') return send({ id, result: { contents: [{ language: 'x', value: `mot ${wordAt(params)}` }, 'aide'] } });
  if (method === 'textDocument/documentSymbol') return send({ id, result: [{ name: 'Boîte', kind: 5, selectionRange: { start: { line: 0, character: 0 } }, children: [{ name: 'ouvrir', kind: 6, selectionRange: { start: { line: 1, character: 0 } } }] }] });
  if (method === 'workspace/symbol') { if (params.query === 'meurs') process.exit(0); return send({ id, result: [{ name: params.query, kind: 12, containerName: 'Boîte', location: { uri: [...docs.keys()][0], range: { start: { line: 1, character: 0 } } } }] }); }
  return send({ id, error: { code: -32601, message: 'inconnu' } });
};
process.stdin.on('data', (chunk) => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const end = input.indexOf('\r\n\r\n');
    if (end < 0) return;
    const size = Number(/content-length: (\d+)/i.exec(input.subarray(0, end).toString())[1]);
    if (input.length < end + 4 + size) return;
    const body = input.subarray(end + 4, end + 4 + size).toString();
    input = input.subarray(end + 4 + size);
    handle(JSON.parse(body));
  }
});
process.stdin.on('end', () => process.exit(0));
