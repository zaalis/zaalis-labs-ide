'use strict';
// A stand-in for zaalis-computerd: JSON lines in, JSON lines out.
//   echo  -> answers at once with the action
//   hang  -> answers {ok:false,error:'stopped',cancelled:true} only once cancelled
//   crash -> exits with code 3 without answering
const readline = require('readline');
const hanging = new Map();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.cancel) {
    if (hanging.has(message.cancel)) {
      hanging.delete(message.cancel);
      process.stdout.write(JSON.stringify({ id: message.cancel, result: { ok: false, error: 'stopped', cancelled: true } }) + '\n');
    }
    return;
  }
  const kind = message.action.action;
  if (kind === 'crash') process.exit(3);
  if (kind === 'hang') { hanging.set(message.id, true); return; }
  process.stdout.write(JSON.stringify({ id: message.id, result: { ok: true, echo: message.action } }) + '\n');
});
