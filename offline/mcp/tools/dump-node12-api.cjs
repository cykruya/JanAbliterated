// Writes src/node12/api.json: what Node.js 12.20.1 really has. build.mjs checks
// every bundle against it. Only needed again when the target version changes:
//   <path to node 12.20.1> tools/dump-node12-api.cjs
'use strict';
const fs = require('fs');
const path = require('path');

if (process.version !== 'v12.20.1') {
  console.error(`Run this with Node.js v12.20.1, not ${process.version}`);
  process.exit(1);
}

const names = (value) => {
  const found = new Set();
  // Up to (not including) Object.prototype and Function.prototype.
  for (let o = value; o && o !== Object.prototype && o !== Function.prototype; o = Object.getPrototypeOf(o)) {
    for (const name of Object.getOwnPropertyNames(o)) found.add(name);
  }
  return [...found].sort();
};

const builtins = {};
for (const id of require('module').builtinModules) {
  if (/^_|^sys$/.test(id)) continue;
  builtins[id] = names(require(id));
}

const globals = [...new Set([
  ...Object.getOwnPropertyNames(globalThis),
  // The CommonJS wrapper's.
  'require', 'module', 'exports', '__filename', '__dirname', 'arguments', 'undefined',
])].sort();

// Own statics and prototype members of the language's constructors.
const language = {};
for (const name of Object.getOwnPropertyNames(globalThis)) {
  const value = globalThis[name];
  if (!/^[A-Z]/.test(name) || (typeof value !== 'function' && typeof value !== 'object') || !value) continue;
  language[name] = {
    static: Object.getOwnPropertyNames(value).sort(),
    prototype: value.prototype ? Object.getOwnPropertyNames(value.prototype).sort() : [],
  };
}
const typed = Object.getPrototypeOf(Uint8Array);
language.TypedArray = {
  static: Object.getOwnPropertyNames(typed).sort(),
  prototype: Object.getOwnPropertyNames(typed.prototype).sort(),
};

const fsPromises = names(fs.promises);

const out = path.join(__dirname, '..', 'src', 'node12', 'api.json');
fs.writeFileSync(out, `${JSON.stringify({ version: process.version, builtins, fsPromises, globals, language })}\n`);
console.log(out);
