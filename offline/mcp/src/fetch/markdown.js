// HTML to Markdown, with the same result as the original server: a port of
// markdownify 1.x (MIT, Matthew Tretter) with the options that server uses,
// ATX headings and otherwise the defaults. Functions are named as there.
import { ELEMENT, elementsNamed, elementsOf, nameOf, TEXT } from "./dom.js";
import { rstrip, strip, stripChars } from "./text.js";

const BLANKS = " \t\r\n";
const BULLETS = "*+-";
const BLOCKS = new Set([
  "p", "blockquote", "article", "div", "section", "ol", "ul", "li", "dl", "dt", "dd",
  "table", "thead", "tbody", "tfoot", "tr", "td", "th",
]);
const NO_FORMAT = new Set(["pre", "code", "kbd", "samp"]);
const HEADING = /^h(\d+)/;
/** The extra columns the colspans of a page may add, however few cells it has. */
const MIN_EXTRA_COLUMNS = 1000;

const isBlock = (node) => Boolean(node) && node.nodeType === ELEMENT && (HEADING.test(nameOf(node)) || BLOCKS.has(nameOf(node)));
const isBlockOrPre = (node) => isBlock(node) || (Boolean(node) && nameOf(node) === "pre");
const isBlank = (text) => strip(text) === "";

/** `text`, stripped, with the space there was on either side. */
function chomp(text) {
  return [text.startsWith(" ") ? " " : "", text.endsWith(" ") ? " " : "", strip(text)];
}

const eachLine = (text, change) => text.split("\n").map(change).join("\n");

const inline = (markup) => (node, text, parents) => {
  if (parents.has("_noformat")) return text;
  const [prefix, suffix, content] = chomp(text);
  return content ? `${prefix}${markup}${content}${markup}${suffix}` : "";
};

const quoted = (title) => (title ? ` "${title.replace(/"/g, '\\"')}"` : "");
const attribute = (node, name) => node.getAttribute(name) || "";
const cellsOf = (node) => [...elementsOf(node)].filter((element) => ["td", "th"].includes(nameOf(element)));
const colspanOf = (cell) => {
  const text = attribute(cell, "colspan");
  return /^\d+$/.test(text) ? Math.max(1, Math.min(1000, Number(text))) : 1;
};

function convertCode(node, text, parents) {
  if (parents.has("_noformat")) return text;
  const [prefix, suffix, content] = chomp(text);
  if (!content) return "";
  const longest = Math.max(0, ...(content.match(/`+/g) || []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const space = longest > 0 ? " " : "";
  return `${prefix}${fence}${space}${content}${space}${fence}${suffix}`;
}

function convertDiv(node, text, parents) {
  text = strip(text);
  if (parents.has("_inline")) return ` ${text} `;
  return text ? `\n\n${text}\n\n` : "";
}

function convertList(node, text, parents) {
  let next = node.nextSibling;
  while (next && !(next.nodeType === ELEMENT || (next.nodeType === TEXT && !isBlank(next.data)))) next = next.nextSibling;
  if (parents.has("li")) return `\n${rstrip(text)}`;
  return `\n\n${text}${next && !["ul", "ol"].includes(nameOf(next)) ? "\n" : ""}`;
}

const convertCell = (node, text) => ` ${strip(text).replace(/\n/g, " ")}${" |".repeat(colspanOf(node))}`;

function convertRow(node, text) {
  const parent = node.parentNode;
  const parentName = parent ? nameOf(parent) : "";
  const cells = cellsOf(node);
  const isFirst = !node.previousElementSibling;
  const isHead = cells.every((cell) => nameOf(cell) === "th") || (parentName === "thead" && [...elementsNamed(parent, "tr")].length === 1);
  const table = parent && parent.parentNode;
  const headMissing =
    isFirst && (parentName !== "tbody" || !table || ![...elementsNamed(table, "thead")].length);
  const columns = cells.reduce((sum, cell) => sum + colspanOf(cell), 0);
  const line = (content) => `| ${Array(columns).fill(content).join(" | ")} |\n`;
  if (isHead && isFirst) return `|${text}\n${line("---")}`;
  const isFirstOfTable = isFirst && (parentName === "table" || (parentName === "tbody" && !parent.previousElementSibling));
  return `${headMissing || isFirstOfTable ? line("") + line("---") : ""}|${text}\n`;
}

const convertStrong = inline("**");
const convertEm = inline("*");
const convertDel = inline("~~");
const convertPlain = inline("");

const CONVERT = {
  a(node, text, parents) {
    if (parents.has("_noformat")) return text;
    const [prefix, suffix, content] = chomp(text);
    if (!content) return "";
    const href = attribute(node, "href");
    const title = attribute(node, "title");
    if (content.replace(/\\_/g, "_") === node.getAttribute("href") && !title) return `<${href}>`;
    return href ? `${prefix}[${content}](${href}${quoted(title)})${suffix}` : content;
  },
  article: convertDiv,
  b: convertStrong,
  blockquote(node, text, parents) {
    text = stripChars(text, BLANKS);
    if (parents.has("_inline")) return ` ${text} `;
    if (!text) return "\n";
    return `\n${eachLine(text, (line) => (line ? `> ${line}` : ">"))}\n\n`;
  },
  br: (node, text, parents) => (parents.has("_inline") ? `${text} ` : `  \n${text}`),
  caption: (node, text) => `${strip(text)}\n\n`,
  code: convertCode,
  dd(node, text, parents) {
    text = strip(text);
    if (parents.has("_inline")) return ` ${text} `;
    if (!text) return "\n";
    return `:${eachLine(text, (line) => (line ? `    ${line}` : "")).slice(1)}\n`;
  },
  del: convertDel,
  div: convertDiv,
  dl: convertDiv,
  dt(node, text, parents) {
    text = strip(text).replace(/[\t \r\n]+/g, " ");
    if (parents.has("_inline")) return ` ${text} `;
    return text ? `\n\n${text}\n` : "\n";
  },
  em: convertEm,
  figcaption: (node, text) => `\n\n${strip(text)}\n\n`,
  hr: () => "\n\n---\n\n",
  i: convertEm,
  img(node, text, parents) {
    const alt = attribute(node, "alt");
    return parents.has("_inline") ? alt : `![${alt}](${attribute(node, "src")}${quoted(attribute(node, "title"))})`;
  },
  kbd: convertCode,
  li(node, text, parents, items) {
    text = strip(text);
    if (!text) return "\n";
    let bullet;
    const list = node.parentNode;
    if (list && nameOf(list) === "ol") {
      const start = attribute(list, "start");
      bullet = `${(/^\d{1,15}$/.test(start) ? Number(start) : 1) + items.indexOf(node)}.`;
    } else {
      let depth = -1;
      for (let element = node; element; element = element.parentNode) if (nameOf(element) === "ul") depth++;
      bullet = BULLETS[(depth + BULLETS.length) % BULLETS.length];
    }
    const indent = " ".repeat(bullet.length + 1);
    return `${bullet} ${eachLine(text, (line) => (line ? indent + line : "")).slice(indent.length)}\n`;
  },
  ol: convertList,
  p(node, text, parents) {
    text = stripChars(text, BLANKS);
    if (parents.has("_inline")) return ` ${text} `;
    return text ? `\n\n${text}\n\n` : "";
  },
  pre(node, text) {
    if (!text) return "";
    return `\n\n\`\`\`\n${rstrip(text.replace(/^[ \n]*\n/, ""), (char) => char === " " || char === "\n")}\n\`\`\`\n\n`;
  },
  q: (node, text) => `"${text}"`,
  s: convertDel,
  samp: convertCode,
  script: () => "",
  section: convertDiv,
  strong: convertStrong,
  style: () => "",
  sub: convertPlain,
  sup: convertPlain,
  table: (node, text) => `\n\n${strip(text)}\n\n`,
  td: convertCell,
  th: convertCell,
  tr: convertRow,
  ul: convertList,
  video(node, text, parents) {
    if (parents.has("_inline")) return text;
    const [source] = [...elementsNamed(node, "source")].filter((element) => element.hasAttribute("src"));
    const src = attribute(node, "src") || (source ? attribute(source, "src") : "");
    const poster = attribute(node, "poster");
    if (src && poster) return `[![${text}](${poster})](${src})`;
    if (src) return `[${text}](${src})`;
    return poster ? `![${text}](${poster})` : text;
  },
};

function convertHeading(depth, text, parents) {
  if (parents.has("_inline")) return text;
  return `\n\n${"#".repeat(Math.max(1, Math.min(6, depth)))} ${strip(text).replace(/[\t \r\n]+/g, " ")}\n\n`;
}

/** The position of each item among the <li>s of its list, counted once. */
class Items {
  constructor() {
    this.lists = new Map();
  }

  indexOf(item) {
    const list = item.parentNode;
    if (!this.lists.has(list)) {
      const items = [...list.childNodes].filter((child) => child.nodeType === ELEMENT && nameOf(child) === "li");
      this.lists.set(list, new Map(items.map((child, i) => [child, i])));
    }
    return this.lists.get(list).get(item);
  }
}

function processText(node, parents) {
  let text = node.data;
  if (!parents.has("pre")) {
    text = text.replace(/[\t \r\n]+/g, (run) => (/[\r\n]/.test(run) ? "\n" : " "));
  }
  if (!parents.has("_noformat")) text = text.replace(/[*_]/g, "\\$&");
  const inBlock = isBlock(node.parentNode);
  if (isBlockOrPre(node.previousSibling) || (inBlock && !node.previousSibling)) text = text.replace(/^[ \t\r\n]+/, "");
  if (isBlockOrPre(node.nextSibling) || (inBlock && !node.nextSibling)) text = rstrip(text);
  return text;
}

/** Whether a child leaves no trace: comments, and blanks beside a block. */
function isIgnored(node, inBlock) {
  if (node.nodeType === ELEMENT) return false;
  if (node.nodeType !== TEXT) return true;
  if (!isBlank(node.data)) return false;
  return (inBlock && (!node.previousSibling || !node.nextSibling)) || isBlockOrPre(node.previousSibling) || isBlockOrPre(node.nextSibling);
}

/** Joins pieces, collapsing the line breaks where two of them meet. */
function joinPieces(pieces) {
  const parts = [""];
  for (const piece of pieces) {
    let start = 0;
    while (piece[start] === "\n") start++;
    let end = piece.length;
    while (end > start && piece[end - 1] === "\n") end--;
    let breaks = start;
    if (start > 0 && parts[parts.length - 1]) breaks = Math.min(2, Math.max(parts.pop().length, start));
    parts.push("\n".repeat(breaks), piece.slice(start, end), piece.slice(end));
  }
  return parts.join("");
}

function processElement(node, name, parents, items) {
  const inBlock = isBlock(node);
  const inside = new Set(parents).add(name);
  if (HEADING.test(name) || name === "td" || name === "th") inside.add("_inline");
  if (NO_FORMAT.has(name)) inside.add("_noformat");
  const pieces = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (isIgnored(child, inBlock)) continue;
    const piece = child.nodeType === TEXT ? processText(child, inside) : processElement(child, nameOf(child), inside, items);
    if (piece) pieces.push(piece);
  }
  const text = inside.has("pre") ? pieces.join("") : joinPieces(pieces);
  if (Object.prototype.hasOwnProperty.call(CONVERT, name)) return CONVERT[name](node, text, parents, items);
  const heading = HEADING.exec(name);
  return heading ? convertHeading(Number(heading[1]), text, parents) : text;
}

/**
 * Clamps the colspans under `root`, in document order, to as many columns
 * beyond one per cell as there are cells (or MIN_EXTRA_COLUMNS), so that the
 * Markdown of a table stays in proportion to its HTML.
 */
export function limitColspans(root) {
  const cells = cellsOf(root);
  let allowance = Math.max(MIN_EXTRA_COLUMNS, cells.length);
  for (const cell of cells) {
    if (!cell.hasAttribute("colspan")) continue;
    const value = cell.getAttribute("colspan");
    const span = Math.max(1, Math.min(/^\d+$/.test(value) ? Number(value) : 1, 1 + allowance));
    allowance -= span - 1;
    cell.setAttribute("colspan", String(span));
  }
}

/** The Markdown for what `root`, a DocumentFragment, holds. */
export const toMarkdown = (root) => stripChars(processElement(root, "[document]", new Set(), new Items()), "\n");
