// How the shell on the other computer is started and talked to, as its form says: see cases.js.
// The part of it that is about the shell is that of Settings > Shell in Jan, and works in the
// same way: src-tauri/plugins/tauri-plugin-agent-tools/src/tools/terminal.rs.
import { randomBytes } from "crypto";
import { breaking } from "./break-event.js";
import { likely } from "./cases.js";
import { expand, macro, macros, replaced } from "./macros.js";

/** The fields that make up what the shell reads. */
const TEXTS = ["shell", "parameters", "initialize", "prefix", "postfix", "terminator", "breakKeys", "interrupt"];
const OWN = ["RNG", "CHATDIR", "PIPE", "COMMANDFILE", "COMMANDEXT", "TERMINATERESPONSE"];

/** The environment variables the form asks for. */
export const variables = (form) => [...new Set(TEXTS.flatMap((field) => macros(form[field])))].filter((name) => !OWN.includes(name));

/** Digits only: they go through every shell and code page as they are. */
export const randomNumber = () => Array.from({ length: 2 }, () => BigInt(`0x${randomBytes(8).toString("hex")}`).toString().padStart(20, "0")).join("");

/** What stays the same in a shell from its start to its end. */
const number = randomNumber();

/** In the arguments of the shell, whoever starts it puts the number of the pipe in place of this. */
export const PIPE = "\u0001PIPE\u0001";

const LINE_ENDS = { lf: "\n", crlf: "\r\n", cr: "\r" };

/**
 * A form for one computer. `environment` has the variables there, their names in
 * capitals, `folder` is the one the shell starts in, and `files` that for the files.
 */
export class Terminal {
  constructor(form, paths, { environment = {}, folder = "", files = "" } = {}) {
    this.form = form;
    this.environment = environment;
    this.folder = folder && paths.join(folder, "");
    this.filesIn(files, paths);
    this.inFile = form.writeToFile === "true";
    this.wantsResponse = [form.initialize, form.prefix, form.postfix].some((text) => macro(text, "TERMINATERESPONSE"));
    /** Whether the shell stays for the next command. */
    this.stays = this.frame("0").terminator !== "";
  }

  filesIn(folder, paths) {
    this.files = paths.join(folder, "");
  }

  expand(text, own) {
    return expand(text, { CHATDIR: this.folder, ...own }, this.environment);
  }

  /** The program, the rest of its command line, and how to stop what it is at. */
  program() {
    const own = { RNG: number, PIPE };
    return {
      program: this.expand(this.form.shell, own).trim().replace(/^"(.*)"$/, "$1").trim(),
      parameters: this.expand(this.form.parameters, own).trim(),
      breaking: breaking(this.form.breakEvent, this.expand(this.form.breakKeys, own)),
    };
  }

  /** `text` with all its lines ending as the user has set, also the last one. */
  lines(text) {
    const end = LINE_ENDS[this.form.lineEnd] || "\n";
    return text && text.replace(/\r\n?/g, "\n").replace(/\n?$/, "\n").replace(/\n/g, end);
  }

  /** The form for the command with this number. */
  frame(random) {
    const file = `${this.files}jan-${random}`;
    const own = { RNG: random, COMMANDFILE: file, COMMANDEXT: this.form.commandExt, TERMINATERESPONSE: `${file}-response` };
    const frame = {};
    for (const field of ["initialize", "prefix", "postfix", "terminator", "interrupt"]) frame[field] = this.expand(this.form[field], own);
    return frame;
  }

  /**
   * What the shell reads to run one command, or none, together with the files that takes.
   * A `isNew` shell, one that has not read anything yet, first reads what initializes it.
   */
  text(isNew, command) {
    const random = randomNumber();
    const frame = this.frame(random);
    const files = [];
    if (this.inFile) files.push({ name: `jan-${random}${this.form.commandExt}`, text: this.lines(command || "") });
    let answer;
    if (this.wantsResponse) {
      const name = `jan-${random}-response`;
      files.push({ name, text: "" });
      if (frame.interrupt) answer = { name, text: this.lines(frame.interrupt) };
    }
    const parts = [isNew ? frame.initialize : "", frame.prefix, this.inFile || command === undefined ? "" : command, frame.postfix];
    return {
      lines: parts.filter(Boolean).map((part) => this.lines(part)).join(""),
      terminator: frame.terminator,
      files,
      /** What to write to which of them on Ctrl+C. */
      answer,
    };
  }
}

// ------------------------------------------------- what the model is told --

/** What to call the shell where the model reads of it. */
export const shellOf = (form) => replaced(form.shell, "%$1%");

/** What the model is told of a shell that stays for the next command, or of one that does not. */
const staying = (form) => (form.terminator ? "The shell starts in a folder of this conversation, which is deleted together with it. The folder and the variables a command sets are there for the next one in the same shell." : "A shell takes one command and ends with it, so open another one for the next.");

/** What the forms for the computer say about writing commands, as long as nobody knows which of them it is. */
export function note(target) {
  const all = new Map();
  for (const { name, form } of likely(target)) {
    const text = expand(form.instructions, {}).trim();
    if (text) all.set(text, [...(all.get(text) || []), name]);
  }
  if (all.size < 2) return [...all.keys()].join("");
  return ["It depends on the computer, and ssh_connect says which of these it is:", ...[...all].map(([text, names]) => `- ${names.join(", ")}: ${text}`)].join("\n");
}

/** What the model is told of it before it writes a command. */
export function syntax(target) {
  const kinds = new Set(likely(target).map(({ form }) => staying(form)));
  return [note(target), kinds.size === 1 && [...kinds][0]].filter(Boolean).join(" ");
}
