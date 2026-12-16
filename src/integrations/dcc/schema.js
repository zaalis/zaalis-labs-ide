'use strict';

// Short helpers for the tool lists of the Maya and Houdini connectors.
const s = { type: 'string' };
const n = { type: 'number' };
const i = { type: 'integer' };
const b = { type: 'boolean' };
const any = {};
const vec = { type: 'array', items: n, minItems: 3, maxItems: 3 };
const list = (items) => ({ type: 'array', items });
const obj = { type: 'object' };
const pick = (...values) => ({ type: 'string', enum: values });

// `required` names end with "!" in `props`. `write` tools change the scene or
// write files: they disappear in read-only mode.
function tool(name, write, description, props = {}, extra = {}) {
  const properties = {};
  const required = [];
  for (const [key, schema] of Object.entries(props)) {
    const clean = key.replace(/!$/, '');
    properties[clean] = schema;
    if (clean !== key) required.push(clean);
  }
  return { name, write, description, command: extra.command || name, ...extra,
    inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
const read = (name, description, props, extra) => tool(name, false, description, props, extra);
const write = (name, description, props, extra) => tool(name, true, description, props, extra);

module.exports = { tool, read, write, s, n, i, b, any, vec, list, obj, pick };
