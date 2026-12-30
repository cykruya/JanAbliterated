// HTML documents, and the text of their elements.
import Element from "@mixmark-io/domino/lib/Element.js";
import { HTMLElement } from "@mixmark-io/domino/lib/htmlelts.js";
import HTMLParser from "@mixmark-io/domino/lib/HTMLParser.js";

export const TEXT = 3;
export const ELEMENT = 1;

export const nameOf = (node) => node.nodeName.toLowerCase();

// domino's live lists cannot be iterated over, which Readability does.
function makeIterable(list) {
  Object.getPrototypeOf(list)[Symbol.iterator] = function* () {
    for (let i = 0; i < this.length; i++) yield this[i];
  };
}

// Nor do they notice a change of the document until asked for their length,
// so that children[0] may still be a child that has left.
const children = Object.getOwnPropertyDescriptor(Element.prototype, "children");
Object.defineProperty(HTMLElement.prototype, "children", {
  get() {
    const list = children.get.call(this);
    return list.length === 0 ? [] : list;
  },
});

/**
 * Parses a page as a browser without scripts does: what is in a <noscript> is
 * part of it. `document` is made fit for Readability, which wants to know the
 * page's address. It is not told: links stay as the page has them.
 */
export function parseHtml(html) {
  const parser = new HTMLParser(undefined, undefined, { scripting_enabled: false });
  parser.parse(html, true);
  const document = parser.document();
  makeIterable(document.getElementsByTagName("*"));
  makeIterable(document.documentElement.children);
  const [base] = elementsNamed(document, "base");
  let baseURI = "about:blank";
  try {
    baseURI = new URL(base.getAttribute("href")).href;
  } catch {}
  document._address = "about:blank";
  Object.defineProperty(document, "baseURI", { value: baseURI });
  return { document };
}

// Elements whose text is not text to read along with the rest.
const APART = new Set(["script", "style", "template", "rt", "rp"]);

/** The pieces of text in `node`, in order; `skip` leaves out whole elements. */
export function* textsOf(node, skip) {
  const own = APART.has(nameOf(node));
  const stack = [node.firstChild];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    stack.push(current.nextSibling);
    if (current.nodeType === TEXT) yield current.data;
    else if (current.nodeType === ELEMENT && (own || !APART.has(nameOf(current))) && !(skip && skip(current))) {
      stack.push(current.firstChild);
    }
  }
}

export const textOf = (node, separator = "", skip) => [...textsOf(node, skip)].join(separator);

/** Every element under `node`, in document order. */
export function* elementsOf(node) {
  const stack = [node.firstChild];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    stack.push(current.nextSibling);
    if (current.nodeType === ELEMENT) {
      yield current;
      stack.push(current.firstChild);
    }
  }
}

export function* elementsNamed(node, name) {
  for (const element of elementsOf(node)) if (nameOf(element) === name) yield element;
}
