// A page's HTML as Markdown: the article Readability finds in it, with the
// page's title on top. A port of the original server's simplify.py (MIT).
import { Readability } from "@mozilla/readability";
import { ELEMENT, elementsOf, nameOf, parseHtml, textOf } from "./dom.js";
import { limitColspans, toMarkdown } from "./markdown.js";
import { linearizeMath } from "./mathml.js";
import { withNote } from "../lib/said.js";
import { said } from "./said.js";
import { collapse, strip } from "./text.js";
import { pageTitle, withTitle } from "./title.js";

export const FAILED = said("notSimplified");
/** The most Markdown kept, in bytes: twice the HTML that is read of a page. */
const OUTPUT_LIMIT_BYTES = 10 * 1024 * 1024;

/** The children of `element` on their own. */
function contentsOf(element) {
  const fragment = element.ownerDocument.createDocumentFragment();
  while (element.firstChild) fragment.appendChild(element.firstChild);
  fragment.normalize();
  return fragment;
}

class ArticleReader extends Readability {
  // domino's querySelectorAll can give a live list, which changes while
  // Readability goes through it.
  _getAllNodesWithTag(node, names) {
    const wanted = new Set(names.map((name) => name.toLowerCase()));
    return [...elementsOf(node)].filter((element) => wanted.has(nameOf(element)));
  }
}

/** What Readability makes of a document, which it takes apart; or undefined. */
function articleOf(document) {
  const article = new ArticleReader(document, { serializer: contentsOf }).parse();
  return article ? article.content : undefined;
}

const textLength = (node) => (node ? collapse(textOf(node, " ")).length : 0);

// Content that is hidden until a script shows it: some servers send a visible
// placeholder first, and the page itself in a hidden container. Readability
// leaves out what is hidden, and finds the placeholder only.

const hides = (declaration) =>
  /^\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*$/i.test(declaration.replace(/!important/gi, ""));

const isHidden = (element) =>
  element.hasAttribute("hidden") ||
  element.getAttribute("aria-hidden") === "true" ||
  (element.getAttribute("style") || "").split(";").some(hides);

/** Parts of a page that are meant to be hidden: menus, dialogs and the like. */
const CHROME = new Set(["nav", "header", "footer", "aside", "menu", "dialog"]);
const CHROME_ROLES = new Set([
  "navigation", "banner", "contentinfo", "complementary", "menu", "menubar", "dialog", "alertdialog",
]);

/** The outermost hidden elements of a page that are not such parts of it. */
function hiddenElements(document) {
  const found = [];
  const visit = (node) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType !== ELEMENT) continue;
      if (CHROME.has(nameOf(child)) || CHROME_ROLES.has(child.getAttribute("role"))) continue;
      if (isHidden(child)) found.push(child);
      else visit(child);
    }
  };
  visit(document);
  return found;
}

/** The article again, with the hidden elements shown that hold more than it. */
function articleWithHidden(html, article) {
  if (!/hidden|display\s*:\s*none/i.test(html)) return undefined;
  const { document } = parseHtml(html);
  const length = textLength(article);
  const larger = hiddenElements(document).filter((element) => textLength(element) > length);
  if (larger.length === 0) return undefined;
  for (const element of larger) {
    element.removeAttribute("hidden");
    element.removeAttribute("aria-hidden");
    const style = (element.getAttribute("style") || "").split(";").filter((declaration) => !hides(declaration));
    element.setAttribute("style", style.join(";"));
  }
  return articleOf(document);
}

// Without Readability: the whole page, but for what is not text.
const NOT_TEXT = new Set([
  "button", "datalist", "fieldset", "form", "input", "label", "legend", "meter", "optgroup", "option", "output",
  "progress", "select", "textarea", "area", "img", "map", "picture", "source", "audio", "track", "video", "embed",
  "iframe", "object", "param", "svg", "dialog", "canvas", "noscript", "script", "template", "link", "style", "nav",
]);

function wholePage(document) {
  const { body } = document;
  if (!body) return undefined;
  linearizeMath(body);
  for (const element of [...elementsOf(body)]) {
    if (NOT_TEXT.has(nameOf(element)) && element.parentNode) element.parentNode.removeChild(element);
  }
  return contentsOf(body);
}

function capped(markdown) {
  const bytes = Buffer.from(markdown);
  if (bytes.length <= OUTPUT_LIMIT_BYTES) return markdown;
  // Not in the middle of a character.
  let end = OUTPUT_LIMIT_BYTES;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return withNote(bytes.toString("utf8", 0, end), said("tooLong", { BYTES: OUTPUT_LIMIT_BYTES }), "\n\n");
}

export function simplify(html, { readability }) {
  const { document } = parseHtml(strip(html));
  const title = pageTitle(document);
  let content;
  if (readability) {
    content = articleOf(document);
    const recovered = articleWithHidden(html, content);
    if (textLength(recovered) > textLength(content)) content = recovered;
  } else {
    content = wholePage(document);
  }
  if (!content) return FAILED;
  linearizeMath(content);
  limitColspans(content);
  const markdown = toMarkdown(content);
  return strip(markdown) ? capped(withTitle(markdown, title)) : FAILED;
}
