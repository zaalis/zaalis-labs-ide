'use strict';
// The real server with a pretend Mac, to try the interface by hand or with a
// browser: node test/fixtures/mac-build-server.js [arm64|x86_64] [port]
const fs = require('node:fs');
const path = require('node:path');
const { fakeMac } = require('../helpers/fake-mac');
const manager = require('../../src/mac-build/manager');

const mac = fakeMac({ cpu: process.argv[2] || 'arm64', authorized: false });
process.env.ZAALIS_DATA_DIR = path.join(mac.root, 'server');
process.env.ZAALIS_PORT = process.argv[3] || '31878';
process.env.ZAALIS_RUST_CORE ||= 'off';
const net = { away: false };
const assistant = path.join(mac.root, 'assistant.zip');
fs.writeFileSync(assistant, 'assistant');
const { createHash } = require('node:crypto');
const pretend = require('node:net').createServer((socket) => {
  // The assistant of the pretend Mac: accepts after three seconds.
  const send = (message) => socket.write(JSON.stringify(message) + '\n'), nonce = createHash('sha256').update(String(Math.random())).digest('hex');
  socket.on('error', () => {});
  socket.on('data', (data) => {
    const message = JSON.parse(String(data));
    if (message.type === 'hello') { send({ type: 'wait' }); setTimeout(() => send({ type: 'mac', name: 'MacBook', host: 'MacBook-de-test.local', user: 'marie', port: 22, hostKey: mac.config.hostKey, nonce }), 1200); }
    if (message.type === 'reveal') setTimeout(() => { fs.mkdirSync(path.join(mac.home, '.ssh'), { recursive: true }); fs.appendFileSync(path.join(mac.home, '.ssh', 'authorized_keys'), `restrict ${message.key} zaalis\n`); send({ type: 'done' }); }, 3000);
  });
}).listen(0, '127.0.0.1', () => { seen.assistantPort = pretend.address().port; });
const seen = { host: 'MacBook-de-test.local', name: 'MacBook de test', addresses: ['127.0.0.1'], sshPort: 22, assistantPort: 0, texts: {} };
const options = {
  link: mac.link, assistant, share: { addresses: ['127.0.0.1'] }, browse: async () => ({ machines: net.away ? [] : [seen], addresses: [] }), build: { pauses: [300, 500, 1000] },
  presence: { every: 1000, knock: async () => (net.away ? 'away' : 'open'), lookup: async () => [], browse: async () => ({ addresses: [] }) },
};
const Original = manager.MacBuildManager;
manager.MacBuildManager = class extends Original { constructor(input) { super({ ...input, options }); } };
const project = path.join(mac.root, 'Mon projet é');
fs.mkdirSync(project);
fs.writeFileSync(path.join(project, 'zaalis.build.json'), JSON.stringify({ name: 'Application', command: 'for i in 1 2 3 4 5 6 7 8; do echo "étape $i sur 8"; sleep 0.4; done\ntest ! -f casse.txt || { echo "src/main.c:12:3: error: use of undeclared identifier"; exit 1; }\necho application > "$ZAALIS_OUT/Mon App.dmg"' }, null, 2));
fs.writeFileSync(path.join(project, 'main.c'), 'int main(){}');
fs.writeFileSync(path.join(project, '.env'), 'CLE=1');
require('node:child_process').execFileSync('git', ['init', '-q'], { cwd: project });
// Orders on stdin: « away », « back », « key » (another host key), « break », « repair ».
process.stdin.on('data', (chunk) => {
  for (const order of String(chunk).split('\n').map((item) => item.trim())) {
    if (order === 'away') { net.away = true; mac.set({ offline: true }); }
    if (order === 'back') { net.away = false; mac.set({ offline: false }); }
    if (order === 'key') { mac.set({ hostKey: require('../helpers/fake-mac').newHostKey() }); }
    if (order === 'break') fs.writeFileSync(path.join(project, 'casse.txt'), 'x');
    if (order === 'repair') fs.rmSync(path.join(project, 'casse.txt'), { force: true });
  }
});
process.on('exit', () => mac.dispose());
console.log(JSON.stringify({ project, fingerprint: require('../../src/mac-build/ssh').fingerprint(mac.config.hostKey.split(' ')[1]) }));
require('../../src/app/server');
