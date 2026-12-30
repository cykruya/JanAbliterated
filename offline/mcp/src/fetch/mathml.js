// Writes MathML out as the text a reader would type for it: `17/64`, `x^2`,
// `sqrt(2)`, `x^(1/3)`. As ordinary markup, a fraction of 17 and 64 would
// read as 1764. A port of the original server's mathml.py (MIT).
import { ELEMENT, elementsNamed, nameOf, TEXT, textOf } from "./dom.js";
import { collapse, spaceRuns, strip } from "./text.js";

/** A number, a name, or any one character: no parentheses needed around it. */
const ATOM = /^(?:[\p{L}\p{N}_.]+|[^\n])$/u;
const ANNOTATIONS = new Set(["annotation", "annotation-xml"]);
const TOKENS = new Set(["mi", "mn", "mo", "mtext", "ms"]);
/** The characters between which two pieces would run together. */
const JOINS = /^[\p{L}\p{N}_.()]$/u;

const firstOf = (text) => String.fromCodePoint(text.codePointAt(0));
const lastOf = (text) => [...text.slice(-2)].pop();
const operand = ({ text, token }) => (token && ATOM.test(text) ? text : `(${text})`);

function join(parts) {
  parts = parts.filter(({ text }) => text);
  let text = "";
  parts.forEach((part, i) => {
    if (i > 0 && !(part.token && parts[i - 1].token) && JOINS.test(lastOf(text)) && JOINS.test(firstOf(part.text))) text += " ";
    text += part.text;
  });
  return { text, token: parts.length === 1 && parts[0].token };
}

/** Whether a fraction is drawn with no line, as a binomial coefficient is. */
function hasNoLine(fraction) {
  const thickness = strip(fraction.getAttribute("linethickness") || "").toLowerCase();
  return /^0*\.?0*([a-z]+|%)?$/.test(thickness) && thickness.includes("0");
}

function render(node) {
  const name = nameOf(node);
  if (ANNOTATIONS.has(name)) return { text: "", token: false };
  if (TOKENS.has(name)) {
    const text = spaceRuns(textOf(node));
    return { text: name === "mtext" ? text : strip(text), token: true };
  }
  const parts = [...node.childNodes].filter((child) => child.nodeType === ELEMENT).map(render);
  const o = parts.map(operand);
  const layout = (text) => ({ text, token: false });
  if (name === "mfrac" && o.length >= 2) return layout(hasNoLine(node) ? `${o[0]} atop ${o[1]}` : `${o[0]}/${o[1]}`);
  if ((name === "msup" || name === "mover") && o.length >= 2) return layout(`${o[0]}^${o[1]}`);
  if ((name === "msub" || name === "munder") && o.length >= 2) return layout(`${o[0]}_${o[1]}`);
  if ((name === "msubsup" || name === "munderover") && o.length >= 3) return layout(`${o[0]}_${o[1]}^${o[2]}`);
  if (name === "msqrt") return layout(`sqrt(${join(parts).text})`);
  if (name === "mroot" && o.length >= 2) return layout(`${o[0]}^(1/${o[1]})`);
  if (name === "semantics" && parts.length > 0) return parts[0];
  if (parts.length > 0) return join(parts);
  return { text: collapse(textOf(node)), token: true };
}

/** Inline elements: what is beside one is beside what it holds. */
const INLINE = new Set([
  "a", "abbr", "b", "bdi", "bdo", "cite", "code", "data", "dfn", "em", "font", "i", "kbd", "label", "mark", "q", "s",
  "samp", "small", "span", "strong", "sub", "sup", "time", "u", "var",
]);

/** The last character of the text before `element`, or the first one after it. */
function edge(element, before) {
  for (let node = element; node; ) {
    for (let next = node; (next = before ? next.previousSibling : next.nextSibling); ) {
      const text = next.nodeType === TEXT ? next.data : next.nodeType === ELEMENT ? textOf(next) : "";
      if (text) return before ? lastOf(text) : firstOf(text);
    }
    const parent = node.parentNode;
    node = parent && INLINE.has(nameOf(parent)) ? parent : undefined;
  }
  return "";
}

const merges = (left, right) => /^[\p{L}\p{N}_)]$/u.test(left) && /^[\p{L}\p{N}_(]$/u.test(right);

/** Replaces each <math> under `root` with its text. */
export function linearizeMath(root) {
  for (const math of [...elementsNamed(root, "math")]) {
    // One inside another is part of it, and is gone with it.
    if (!root.contains(math)) continue;
    let { text } = render(math);
    if (text && merges(edge(math, true), firstOf(text))) text = ` ${text}`;
    if (text && merges(lastOf(text), edge(math, false))) text += " ";
    math.parentNode.replaceChild(math.ownerDocument.createTextNode(text), math);
  }
}
