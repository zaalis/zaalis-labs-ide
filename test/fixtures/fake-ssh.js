'use strict';
// Stands in for the ssh program in the tests of src/mac-build. The "Mac" is a
// folder: its home, a host key, and config.json, which the test rewrites to
// switch it off, change its key or cut the link. Commands run for real, in
// bash, with a PATH where macOS programs are imitated (see helpers/fake-mac.js).
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const mac = process.env.ZAALIS_FAKE_MAC;
const config = JSON.parse(fs.readFileSync(path.join(mac, 'config.json'), 'utf8'));
const options = {}, words = []; let identity = '', port = '22';
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (words.length) { words.push(argv[i]); continue; }
  if (argv[i] === '-o') { const [key, ...rest] = argv[++i].split('='); options[key] = rest.join('='); }
  else if (argv[i] === '-p') port = argv[++i];
  else if (argv[i] === '-i') identity = argv[++i];
  else if (argv[i] === '-F') i++;
  else if (argv[i] !== '-T') words.push(argv[i]);
}
const [user, host] = words[0].split('@'), command = words.slice(1).join(' ');
fs.appendFileSync(path.join(mac, 'connections.log'), JSON.stringify({ user, host, port, options, command }) + '\n');
const die = (message, code = 255) => { process.stderr.write(message + '\n'); process.exit(code); };

if (options.StrictHostKeyChecking === 'no') die('fake-ssh: StrictHostKeyChecking=no is forbidden', 99);
if (config.hosts && !config.hosts.includes(host)) die(`ssh: Could not resolve hostname ${host}: Name or service not known`);
if (config.offline) die(`ssh: connect to host ${host} port ${port}: Connection timed out`);
if (config.loginDisabled) die(`ssh: connect to host ${host} port ${port}: Connection refused`);

const known = path.resolve(options.UserKnownHostsFile), alias = options.HostKeyAlias;
const line = (fs.existsSync(known) ? fs.readFileSync(known, 'utf8') : '').split('\n').find((item) => item.startsWith(alias + ' '));
if (line && line !== `${alias} ${config.hostKey}`) die('@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.');
if (!line) {
  if (options.StrictHostKeyChecking !== 'accept-new') die('Host key verification failed.');
  fs.appendFileSync(known, `${alias} ${config.hostKey}\n`);
}

function run() {
  const child = spawn(config.shell || 'bash', ['-c', (config.greeting ? `echo "${config.greeting}"; ` : '') + command], {
    cwd: path.join(mac, 'home'), stdio: ['pipe', 'pipe', 'inherit'],
    env: { HOME: path.join(mac, 'home'), PATH: `${path.join(mac, 'bin')}${path.delimiter}${config.path || process.env.PATH}`, FAKE_MAC: mac, TMPDIR: process.env.TMPDIR || '/tmp' },
  });
  process.stdin.pipe(child.stdin); child.stdin.on('error', () => {});
  let passed = 0;
  child.stdout.on('data', (chunk) => {
    // The cable is pulled after so many bytes; `cuts` says how many times.
    const live = JSON.parse(fs.readFileSync(path.join(mac, 'config.json'), 'utf8'));
    if (live.cutAfter !== undefined && (!live.cutCommand || command.includes(live.cutCommand)) && passed + chunk.length > live.cutAfter && live.cuts !== 0) {
      fs.writeFileSync(path.join(mac, 'config.json'), JSON.stringify({ ...live, cuts: (live.cuts ?? 1) - 1 }));
      process.stdout.write(chunk.subarray(0, Math.max(0, live.cutAfter - passed)), () => { child.kill('SIGKILL'); die('client_loop: send disconnect: Connection reset'); });
      return;
    }
    passed += chunk.length;
    process.stdout.write(chunk);
  });
  child.on('close', (code) => { process.exitCode = code ?? 255; process.stdin.destroy(); });
}

if (options.PreferredAuthentications === 'none') die(`${user}@${host}: Permission denied (publickey,password,keyboard-interactive).`);
if (options.PubkeyAuthentication === 'no') {
  process.stdout.write(`(${user}@${host}) Password:`);
  process.stdin.setRawMode?.(true);
  let typed = '';
  process.stdin.on('data', function read(chunk) {
    typed += chunk;
    if (!/[\r\n]/.test(typed)) return;
    process.stdin.off('data', read); process.stdin.setRawMode?.(false);
    if (typed.replace(/[\r\n]+$/, '') !== config.password) die(`\n${user}@${host}: Permission denied (publickey,password,keyboard-interactive).`);
    process.stdout.write('\n'); run();
  });
} else {
  const key = fs.readFileSync(path.resolve(identity) + '.pub', 'utf8').trim().split(/\s+/)[1];
  let allowed = '';
  try { allowed = fs.readFileSync(path.join(mac, 'home', '.ssh', 'authorized_keys'), 'utf8'); } catch { /* no key yet */ }
  if (config.refuseKey || !allowed.split('\n').some((item) => item.startsWith('restrict ssh-ed25519 ' + key))) die(`${user}@${host}: Permission denied (publickey).`);
  run();
}
