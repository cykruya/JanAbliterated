// The Python string functions whose exact behaviour shows in the results:
// what counts as whitespace, as a line, and as one character.

const SPACE = "\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const LEADING = new RegExp(`^[${SPACE}]+`);
const RUNS = new RegExp(`[${SPACE}]+`, "g");
const ONE = new RegExp(`[${SPACE}]`);

export const lstrip = (text) => text.replace(LEADING, "");

// By hand: /\s+$/ is quadratic in a long run of spaces that is not at the end.
export function rstrip(text, isSpace = (char) => ONE.test(char)) {
  let end = text.length;
  while (end > 0 && isSpace(text[end - 1])) end--;
  return text.slice(0, end);
}

export const strip = (text) => lstrip(rstrip(text));

/** str.strip(chars) */
export function stripChars(text, chars) {
  let start = 0;
  while (start < text.length && chars.includes(text[start])) start++;
  return rstrip(text.slice(start), (char) => chars.includes(char));
}

/** str.split() */
export const words = (text) => strip(text).split(RUNS).filter(Boolean);

/** " ".join(str.split()) */
export const collapse = (text) => strip(text).replace(RUNS, " ");

/** re.sub(r"\s+", " ", str) */
export const spaceRuns = (text) => text.replace(RUNS, " ");

export function splitlines(text) {
  const lines = text.split(/\r\n|[\n\v\f\r\x1c-\x1e\x85\u2028\u2029]/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** repr(str) */
export function repr(text) {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  const escaped = text.replace(/[\\\x00-\x1f\x7f-\xa0\xad'"]/g, (char) => {
    if (char === "\\") return "\\\\";
    if (char === "'" || char === '"') return char === quote ? `\\${char}` : char;
    const named = { "\n": "\\n", "\r": "\\r", "\t": "\\t" }[char];
    return named || `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`;
  });
  return quote + escaped + quote;
}

/**
 * text[start:start + length] and len(text), counted in Unicode characters as
 * Python does, not in UTF-16 units, so that no emoji is cut in half.
 */
export function sliceCharacters(text, start, length) {
  let from = text.length;
  let to = text.length;
  let count = 0;
  for (let i = 0; i < text.length; count++) {
    if (count === start) from = i;
    if (count === start + length) to = i;
    const code = text.charCodeAt(i);
    const next = text.charCodeAt(i + 1);
    i += code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
  }
  const taken = Math.max(0, Math.min(length, count - start));
  return { text: from < to ? text.slice(from, to) : "", taken, total: count };
}
