// What is done on the other computer when a command is to be stopped: the user chooses that in the
// form, as in Settings > Shell of Jan (breaking.rs). Windows tells the programs at the console
// there, of Ctrl+C or of Ctrl+Break, or they get whatever keys the user has written down.
import { said } from "./said.js";

/** The parts of a KEY_EVENT_RECORD of Windows in their order, each with what it is if it is not there, and the most it can be. */
const PARTS = [
  ["bKeyDown", 0, 0xffffffff],
  ["wRepeatCount", 1, 0xffff],
  ["wVirtualKeyCode", 0, 0xffff],
  ["wVirtualScanCode", 0, 0xffff],
  ["UnicodeChar", 0, 0xffff],
  ["dwControlKeyState", 0, 0xffffffff],
];

/** What a line with a key event looks like, for the settings page, too. */
export const KEY = `^[\\s,]*((${PARTS.map(([name]) => name).join("|")})=(0x[\\da-f]{1,8}|\\d{1,10})([\\s,]+|$))+$`;

/** One key event a line, such as `bKeyDown=1 UnicodeChar=0x03`, as six numbers. */
function keys(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  return lines.map((line) => {
    const given = Object.fromEntries(line.split(/[\s,]+/).map((part) => part.toLowerCase().split("=")).map(([name, value]) => [name, Number(value)]));
    const numbers = PARTS.map(([name, usual]) => given[name.toLowerCase()] ?? usual);
    const isKey = new RegExp(KEY, "i").test(line) && PARTS.every(([, , most], at) => numbers[at] <= most);
    if (!isKey) throw new Error(said("shellNotReady", { PROBLEM: `is set to be stopped with a key event that is none: ${line.trim()}`, PRINTED: "" }).trim());
    return numbers;
  });
}

/** `{ event, keys }`: one of `ctrl-c`, `ctrl-break` and `keys`, and for the last of them which ones. */
export function breaking(event, text) {
  const is = (event || "").trim().toLowerCase();
  if (is === "keys") return { event: is, keys: keys(text) };
  return { event: is === "ctrl-break" ? is : "ctrl-c", keys: [] };
}

/** The characters that makes at a terminal, where there are neither events nor keys. */
export const typed = ({ event, keys }) =>
  event === "keys" ? keys.filter(([isDown, , , , code]) => isDown && code).map(([, count, , , code]) => String.fromCharCode(code).repeat(count)).join("") : { "ctrl-c": "\x03", "ctrl-break": "\x1c" }[event];
