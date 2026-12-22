'use strict';
// Preloaded before server.js (node -r): prints the registered routes, in order, then exits.
const Module = require('node:module');
const load = Module._load;
let app = null;
Module._load = function (name, ...rest) {
  const value = load.call(this, name, ...rest);
  if (name !== 'express' || value.__listed) return value;
  const wrapped = Object.assign((...args) => { const made = value(...args); app ||= made; return made; }, value, { __listed: true });
  return wrapped;
};
setTimeout(() => {
  const lines = [];
  for (const layer of app.router.stack) {
    if (layer.route) for (const method of Object.keys(layer.route.methods)) for (const path of [].concat(layer.route.path)) lines.push(`${method.toUpperCase()} ${path}`);
    else lines.push(`USE ${layer.handle.name || '-'}`);
  }
  require('node:fs').writeFileSync(process.env.ZAALIS_ROUTES_OUT, lines.join('\n') + '\n');
  process.exit(0);
}, 2500);
