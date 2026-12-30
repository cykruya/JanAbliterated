// Puts the page's title on top of its Markdown, unless it opens with it:
// Readability takes a heading that repeats the title out of the article. A
// port of the original server's title.py (MIT).
import { elementsNamed, nameOf, textOf } from "./dom.js";
import { collapse, lstrip, rstrip, splitlines, strip } from "./text.js";

/** `text` as its words, in one case, with a space around each. */
function normalized(text) {
  const words = text.toUpperCase().toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return words ? ` ${words.join(" ")} ` : "";
}

/**
 * What a reader sees of a line of Markdown: not where its links lead, nor its
 * HTML tags. Each search for a closing character goes forward only, and is not
 * repeated after it failed, so that this is linear in the line's length.
 */
function visible(line) {
  const parts = [];
  const missing = new Set();
  for (let i = 0; i < line.length; ) {
    if (line[i] === "\\" && i + 1 < line.length) {
      parts.push(line[i + 1]);
      i += 2;
      continue;
    }
    const pair = [["`", "`"], ["<", ">"], ["](", ")"]].find(([opener, closer]) => {
      if (missing.has(closer) || !line.startsWith(opener, i)) return false;
      if (opener === "<" && !/^[A-Za-z/!?]/.test(line.slice(i + 1, i + 2))) return false;
      if (line.indexOf(closer, i + opener.length) !== -1) return true;
      missing.add(closer);
      return false;
    });
    if (pair) {
      const start = i + pair[0].length;
      const end = line.indexOf(pair[1], start);
      parts.push(pair[0] === "`" ? line.slice(start, end) : " ");
      i = end + 1;
    } else {
      parts.push(line[i++]);
    }
  }
  return parts.join("");
}

/** A candidate's text, without the "¶" of a permalink. */
const clean = (text) => strip(rstrip(collapse(text), (char) => char === "¶"));
const isPermalink = (element) =>
  nameOf(element) === "a" && (element.getAttribute("class") || "").split(/\s+/).includes("headerlink");

/**
 * og:title; or the first <h1> when the <title> holds it, and only adds the
 * site's name; or the <title>; or the first <h1>.
 */
export function pageTitle(document) {
  const [titleElement] = elementsNamed(document, "title");
  const [h1] = elementsNamed(document, "h1");
  const og = [...elementsNamed(document, "meta")].find((meta) => meta.getAttribute("property") === "og:title");
  const ogTitle = og ? clean(og.getAttribute("content") || "") : "";
  const title = titleElement ? clean(textOf(titleElement, " ")) : "";
  const heading = h1 ? clean(textOf(h1, " ", isPermalink)) : "";
  if (ogTitle) return ogTitle;
  if (normalized(heading) && normalized(title).includes(normalized(heading))) return heading;
  return title || heading;
}

function opensWithTitle(markdown, title) {
  const first = splitlines(markdown.slice(0, 1e6)).find((text) => strip(text) !== "") || "";
  const line = normalized(visible(first));
  const wanted = normalized(title);
  if (!line || !wanted) return false;
  // A heading may say more than the title, or less. Any other line has to be
  // the title: one that only mentions it does not name the page.
  if (lstrip(first).startsWith("#")) return line.includes(wanted) || wanted.includes(line);
  return line === wanted;
}

export function withTitle(markdown, title) {
  if (markdown.startsWith("<error>") || !title || opensWithTitle(markdown, title)) return markdown;
  return `# ${title.replace(/[\\`*_[\]<>#&|~]/g, "\\$&")}\n\n${lstrip(markdown)}`;
}
