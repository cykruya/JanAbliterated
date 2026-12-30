// Static check of a (not minified) bundle against what Node.js 12.20.1 really
// has (src/node12/api.json). Reports, with the lines they are used on:
//
//   globals   free variables that are not globals there, unless the code tests
//             for them: `typeof X`, and `typeof X !== "undefined" && X.y`
//   modules   require() of a module that is not a builtin there
//   members   `fs.rmSync`: an export its builtin module does not have there
//   methods   calls to language methods it lacks (`x.replaceAll()`), by name
//   dynamic   require(<expression>), which cannot be checked
//   regexps   flags or syntax its regular expressions do not know
import { readFileSync } from "node:fs";
import * as acorn from "acorn";
import * as walk from "acorn-walk";
import { analyze } from "eslint-scope";

const api = JSON.parse(
  readFileSync(new URL("../src/node12/api.json", import.meta.url), "utf8"),
);
export const NODE12 = api;

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const own = (object, key) => (hasOwn(object, key) ? object[key] : undefined);

/** Builtins reached as a property of another one, with their own exports. */
const NESTED = { "fs.promises": "fs/promises", "path.posix": "path", "path.win32": "path" };

/** The string `node` is known to be at build time, else undefined. */
function literal(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  return undefined;
}

/** The name `node` (a MemberExpression) reads, else undefined. */
function propertyName(node) {
  return node.computed ? literal(node.property) : node.property.name;
}

/** The module `node` requires: `require("x")`, or that in `__toESM()`. */
function requiredModule(node) {
  if (node?.type !== "CallExpression" || node.callee.type !== "Identifier") return undefined;
  if (node.callee.name === "__toESM") return requiredModule(node.arguments[0]);
  return node.callee.name === "require" ? literal(node.arguments[0]) : undefined;
}

/** Is `node` only evaluated once a `typeof` of the same has shown it exists? */
function isGuarded(node, parents, code) {
  const text = code.slice(node.start, node.end);
  const tests = (test) => {
    let found = false;
    walk.simple(test, {
      UnaryExpression({ operator, argument }) {
        if (operator === "typeof" && code.slice(argument.start, argument.end) === text) found = true;
      },
    });
    return found;
  };
  if (parents.get(node)?.operator === "typeof") return true;
  for (let child = node, parent = parents.get(node); parent; child = parent, parent = parents.get(parent)) {
    if (/Function/.test(parent.type)) return false;
    const test = parent.type === "LogicalExpression" ? parent.left : parent.test;
    if (/^(Logical|Conditional)Expression$|^IfStatement$/.test(parent.type) && test !== child && tests(test)) {
      return true;
    }
  }
  return false;
}

/** Functions and objects of builtin modules have these too. */
const isInherited = (name) => name in Function.prototype;

/**
 * Scan `code`. `features` maps a language method's name to when it counts as
 * used: `true`, or a function of its MemberExpression and its ancestors, which
 * may return the name to report it by.
 */
export function scan(code, features = {}) {
  const ast = acorn.parse(code, {
    ecmaVersion: "latest",
    sourceType: "script",
    allowHashBang: true,
    ranges: true,
    locations: true,
  });
  const scopes = analyze(ast, {
    ecmaVersion: 2022,
    sourceType: "commonjs",
    ignoreEval: true,
  });

  const found = { globals: new Map(), modules: new Map(), members: new Map(), methods: new Map(), dynamic: [], regexps: [] };
  const note = (map, name, node) => {
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(node.loc.start.line);
  };

  const parents = new Map();
  walk.fullAncestor(ast, (node, _state, ancestors) => {
    const parent = ancestors[ancestors.length - 2];
    if (parent) parents.set(node, parent);
    if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require") {
      const id = literal(node.arguments[0]);
      if (id === undefined) found.dynamic.push(node.loc.start.line);
      else if (!hasOwn(api.builtins, id)) note(found.modules, id, node);
    }
    if (node.type === "MemberExpression") {
      const name = propertyName(node);
      const test = name === undefined ? undefined : own(features, name);
      const used = typeof test === "function" ? test(node, ancestors) : test;
      if (used) note(found.methods, used === true ? name : used, node);
    }
    if (node.type === "Literal" && node.regex) {
      if (/[dv]/.test(node.regex.flags) || /\(\?[ims-]+[:)]/.test(node.regex.pattern)) {
        found.regexps.push(`${node.loc.start.line}: /${node.regex.pattern.slice(0, 40)}/${node.regex.flags}`);
      }
    }
    if ((node.type === "NewExpression" || node.type === "CallExpression") && node.callee.type === "Identifier" && node.callee.name === "RegExp") {
      const flags = literal(node.arguments[1]);
      if (flags && /[dv]/.test(flags)) found.regexps.push(`${node.loc.start.line}: RegExp(…, "${flags}")`);
    }
  });

  // Free variables. In a CommonJS bundle every one is a global, or require.
  const free = new Map();
  for (const scope of [scopes.globalScope]) {
    for (const reference of scope.through) free.set(reference.identifier, reference);
  }
  for (const identifier of free.keys()) {
    const { name } = identifier;
    if (api.globals.includes(name) || isInherited(name) || isGuarded(identifier, parents, code)) continue;
    note(found.globals, name, identifier);
  }

  // Exports of builtins, through the variables that hold them.
  const check = (module, node) => {
    const exports = own(api.builtins, module) ?? (module === "fs/promises" ? api.fsPromises : undefined);
    if (!exports) return;
    let member = parents.get(node);
    let object = node;
    if (member?.type === "MemberExpression" && member.object === object && propertyName(member) === "default") {
      object = member;
      member = parents.get(member);
    }
    if (member?.type === "MemberExpression" && member.object === object) {
      const name = propertyName(member);
      if (name === undefined) return;
      const nested = own(NESTED, `${module}.${name}`);
      if (nested) check(nested, member);
      else if (!exports.includes(name) && !isInherited(name) && !isGuarded(member, parents, code)) {
        note(found.members, `${module}.${name}`, member);
      }
    } else if (member?.type === "VariableDeclarator" && member.init === object) {
      bind(module, member.id);
    } else if (member?.type === "AssignmentExpression" && member.right === object) {
      bind(module, member.left);
      check(module, member);
    }
  };
  const variables = new Map();
  const bound = new Set();
  for (const scope of scopes.scopes) {
    for (const variable of scope.variables) {
      for (const definition of variable.defs) variables.set(definition.name, variable);
    }
    for (const reference of scope.references) {
      if (reference.resolved) variables.set(reference.identifier, reference.resolved);
    }
  }
  const bind = (module, id) => {
    if (id.type === "ObjectPattern") {
      const exports = own(api.builtins, module) ?? (module === "fs/promises" ? api.fsPromises : []);
      for (const property of id.properties) {
        if (property.type !== "Property") continue;
        const name = property.computed ? literal(property.key) : property.key.name ?? property.key.value;
        if (name && !exports.includes(name)) note(found.members, `${module}.${name}`, property);
      }
    } else if (id.type === "Identifier") {
      const variable = variables.get(id);
      if (!variable || bound.has(variable)) return;
      bound.add(variable);
      for (const reference of variable.references) {
        if (reference.identifier !== id) check(module, reference.identifier);
      }
    }
  };
  walk.full(ast, (node) => {
    const module = requiredModule(node);
    if (module !== undefined && requiredModule(parents.get(node)) === undefined) check(module, node);
  });

  // The language methods of constructors: `Object.hasOwn`, `Promise.any`.
  walk.full(ast, (node) => {
    if (node.type !== "MemberExpression" || node.object.type !== "Identifier" || !free.has(node.object)) return;
    const entry = own(api.language, node.object.name);
    const name = propertyName(node);
    const inherited = /^(Big)?(Ui|I)nt\d+(Clamped)?Array$|^Float\d+Array$/.test(node.object.name) ? api.language.TypedArray.static : [];
    if (entry && name && !entry.static.includes(name) && !inherited.includes(name) && !isInherited(name)) {
      note(found.methods, `${node.object.name}.${name}`, node);
    }
  });
  return found;
}
