// Carriage returns: in what a command prints, and in the files the model edits.

// Two columns, but not Cyrillic and others that only some computers give two: the
// programs that clear a line with spaces count one.
const isWide = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]/u;
const hasNoWidth = /[\p{M}\u200b-\u200f]/u;

/** What a terminal shows of a line, in which a carriage return leads back to its beginning. */
function overwritten(line) {
  let cells = []; // The second one of a wide character is empty.
  let at = 0;
  const blank = (cell) => {
    if (cells[cell] === "" && cell > 0) cells[cell - 1] = " ";
    if (cells[cell + 1] === "") cells[cell + 1] = " ";
    cells[cell] = " ";
  };
  for (const [text, erase] of line.matchAll(/\x1b\[([0-9;?]*)K|\x1b\[[0-?]*[ -/]*[@-~]|[^]/gu)) {
    if (text === "\r") at = 0;
    else if (text === "\t") at = (Math.floor(at / 8) + 1) * 8;
    else if (erase !== undefined) {
      // To the end of the line, unless it says otherwise.
      for (let cell = erase === "2" || erase === "1" ? 0 : at; cell < (erase === "1" ? at : cells.length); cell++) blank(cell);
    } else if (hasNoWidth.test(text)) {
      const last = cells[at - 1] === "" ? at - 2 : at - 1;
      if (cells[last]) cells[last] += text;
    } else if (text >= " " && text !== "\x7f") {
      const width = isWide.test(text) ? 2 : 1;
      while (cells.length < at + width) cells.push(" ");
      for (let cell = at; cell < at + width; cell++) blank(cell);
      cells[at] = text;
      if (width === 2) cells[at + 1] = "";
      at += width;
    }
  }
  return cells.join("").replace(/ +$/, "");
}

/** The output of a command as a terminal shows it, in which a progress bar is there once. */
export const asShown = (output) =>
  output.split("\n").map((line) => {
    let end = line.length;
    while (line[end - 1] === "\r") end--;
    const text = line.slice(0, end);
    return text.includes("\r") ? overwritten(text) : text;
  }).join("\n");

const asLf = (text) => text.replace(/\r\n/g, "\n");
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `text` with an edit, and how often that applied. The model need not know how the
 * lines of the file end. They end afterwards as they did, new ones like the rest.
 */
export function edited(text, { old_text, new_text }) {
  const usual = text.split("\r\n").length * 2 > text.split("\n").length + 1 ? "\r\n" : "\n";
  const lines = asLf(new_text).split("\n");
  let count = 0;
  const result = text.replace(new RegExp(literal(asLf(old_text)).replace(/\n/g, "\\r?\\n"), "g"), (found) => {
    count++;
    const ends = found.match(/\r?\n/g) || [];
    return lines.map((line, n) => (n + 1 === lines.length ? line : line + (ends.length === lines.length - 1 ? ends[n] : ends[0] || usual))).join("");
  });
  return { text: result, count };
}
