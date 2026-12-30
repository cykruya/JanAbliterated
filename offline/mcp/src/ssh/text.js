// Carriage returns: in what a command prints, and in the files the model edits.

// The characters that take two columns, as conhost, the console of Windows, has them:
// src/types/CodepointWidthDetector.cpp of https://github.com/microsoft/terminal.
// Whether Cyrillic, Greek and others take one or two, it leaves to its font. Here it is
// one, as the programs count that clear a line with spaces.
const isWide = /[\u1100-\u115f\u231a-\u231b\u2329-\u232a\u23e9-\u23ec\u23f0\u23f3\u25fd-\u25fe\u2614-\u2615\u2630-\u2637\u2648-\u2653\u267f\u268a-\u268f\u2693\u26a1\u26aa-\u26ab\u26bd-\u26be\u26c4-\u26c5\u26ce\u26d4\u26ea\u26f2-\u26f3\u26f5\u26fa\u26fd\u2705\u270a-\u270b\u2728\u274c\u274e\u2753-\u2755\u2757\u2795-\u2797\u27b0\u27bf\u2b1b-\u2b1c\u2b50\u2b55\u2e80-\u3029\u302e-\u303e\u3041-\u3096\u309b-\u3247\u3250-\ua4c6\ua960-\ua97c\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6b\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{16fe3}\u{16ff0}-\u{1b2fb}\u{1d300}-\u{1d376}\u{1f004}\u{1f0cf}\u{1f18e}\u{1f191}-\u{1f19a}\u{1f200}-\u{1f320}\u{1f32d}-\u{1f335}\u{1f337}-\u{1f37c}\u{1f37e}-\u{1f393}\u{1f3a0}-\u{1f3ca}\u{1f3cf}-\u{1f3d3}\u{1f3e0}-\u{1f3f0}\u{1f3f4}\u{1f3f8}-\u{1f43e}\u{1f440}\u{1f442}-\u{1f4fc}\u{1f4ff}-\u{1f53d}\u{1f54b}-\u{1f54e}\u{1f550}-\u{1f567}\u{1f57a}\u{1f595}-\u{1f596}\u{1f5a4}\u{1f5fb}-\u{1f64f}\u{1f680}-\u{1f6c5}\u{1f6cc}\u{1f6d0}-\u{1f6d2}\u{1f6d5}-\u{1f6df}\u{1f6eb}-\u{1f6ec}\u{1f6f4}-\u{1f6fc}\u{1f7e0}-\u{1f7f0}\u{1f90c}-\u{1f93a}\u{1f93c}-\u{1f945}\u{1f947}-\u{1f9ff}\u{1fa70}-\u{1faf8}\u{20000}-\u{3fffd}]/u;
const hasNoWidth = /[\p{M}\u200b-\u200f]/u;

const moves = /[\r\b]|\x1b\[[0-9;]*[CDGX`]/;
const parts = /\x1b\[\??([0-9;]*)([CDGKX`])|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]PX^_][^\x07\x1b\r]*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]|[^]/gu;
const COLUMNS = 120;

/**
 * What a terminal shows of a line in which the cursor goes back. The same as in
 * src/tools/carriage.rs of Jan's own shell, where it is compared to conhost.
 */
function overwritten(line) {
  const cells = []; // The second one of a wide character is empty.
  let at = 0;
  const erase = (from, to) => {
    for (let cell = from; cell < Math.min(to, cells.length); cell++) {
      if (cells[cell] === "" && cell > 0) cells[cell - 1] = " ";
      if (cells[cell + 1] === "") cells[cell + 1] = " ";
      cells[cell] = " ";
    }
  };
  for (const [text, numbers, command] of line.matchAll(parts)) {
    if (command) {
      const count = Math.max(1, parseInt(numbers, 10) || 0);
      const last = Math.max(cells.length, at, COLUMNS - 1);
      if (command === "C") at = Math.min(at + count, last);
      else if (command === "D") at = Math.max(at - count, 0);
      else if (command === "X") erase(at, at + count);
      else if (command === "K") {
        for (const which of numbers.split(";")) {
          if (which === "" || which === "0") erase(at, Infinity);
          else if (which === "1") erase(0, at + 1);
          else if (which === "2") erase(0, Infinity);
        }
      } else at = Math.min(count - 1, last);
    } else if (text === "\r") at = 0;
    else if (text === "\b") at = Math.max(at - 1, 0);
    else if (text === "\t") at = (Math.floor(at / 8) + 1) * 8;
    else if (hasNoWidth.test(text)) {
      const last = cells[at - 1] === "" ? at - 2 : at - 1;
      if (cells[last]) cells[last] += text;
    } else if (!/^[\x00-\x1f\x7f-\x9f]/.test(text)) {
      const width = isWide.test(text) ? 2 : 1;
      while (cells.length < at + width) cells.push(" ");
      erase(at, at + width);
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
    return moves.test(text) ? overwritten(text) : text;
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
