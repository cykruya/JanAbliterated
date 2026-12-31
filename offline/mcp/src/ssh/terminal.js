// How the shell on the other computer is started and talked to, as the user has set it on
// the settings page. The form is that of Settings > Shell in Jan, and works in the same
// way: src-tauri/plugins/tauri-plugin-agent-tools/src/tools/terminal.rs.
//
// It is one form for every computer there is. One that names a program only Windows has
// is of no use elsewhere; there, the preset for Unix is taken instead.
import { randomBytes } from "crypto";
import windowsPresets from "../../../../src-tauri/plugins/tauri-plugin-agent-tools/shell-presets.json";

const TERMINATOR = "JANCMDSTREAMTERMINATOR$(RNG)JANCMDSTREAMTERMINATOR";
/** For Linux, macOS and the like: works in every POSIX shell, so in the login shell, too. */
const unix = {
  shell: "$(SHELL)",
  parameters: "",
  // Ctrl+C ends the command, or with several lines this one, and not the shell.
  initialize: ["trap 'JAN_STOPPED=130; break 999 2>/dev/null' INT"],
  lineEnd: "lf",
  postfix: ["{", "  JAN_EXIT=$?", "  JAN_EXIT=${JAN_STOPPED:-$JAN_EXIT}", "  JAN_STOPPED=", "  echo", '  echo "Exit code: $JAN_EXIT"', `  echo ${TERMINATOR}`, "} 2>/dev/null"],
  terminator: TERMINATOR,
  interrupt: [],
  instructions: "Commands run in the login shell of the account: write the syntax of a POSIX shell.",
};
const unixPresets = [
  { id: "unix", name: "Linux / macOS", ...unix, instructions: `${unix.instructions} If a command is stopped, only the part that runs is. What comes after it still runs, also on the same line.`, writeToFile: false, commandExt: "", prefix: [] },
  // In a loop, for the shells in which the trap can end nothing but that. zsh does not see the loop from within a file.
  { id: "unix-file", name: "Linux / macOS with command file", ...unix, writeToFile: true, commandExt: ".sh", prefix: ['for JAN_ONCE in 1; do eval "$(cat "$(COMMANDFILE)$(COMMANDEXT)")"; done </dev/null'] },
];

/** The fields of the form, each with the variable that holds it. */
export const FIELDS = {
  shell: "SHELL",
  parameters: "PARAMETERS",
  initialize: "INITIALIZE",
  writeToFile: "WRITE_TO_FILE",
  commandExt: "COMMANDEXT",
  lineEnd: "LINE_END",
  prefix: "PREFIX",
  postfix: "POSTFIX",
  terminator: "TERMINATOR",
  interrupt: "INTERRUPT",
  instructions: "INSTRUCTIONS",
};

const joined = ({ id, name, ...fields }) => {
  const form = {};
  for (const field of Object.keys(FIELDS)) form[field] = [].concat(fields[field]).join("\n");
  return form;
};

/** What the settings page suggests: `[{ id, name, form }]`. */
export const presets = [...windowsPresets, ...unixPresets].map((preset) => ({ id: preset.id, name: preset.name, form: joined(preset) }));
const presetFor = (id) => presets.find((preset) => preset.id === id).form;

const stem = (program) => program.trim().replace(/^"|"$/g, "").split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, "");

/** What runs the commands: some shells are started with the help of cmd. */
const programOf = ({ shell, parameters }) => {
  const [, quoted, plain] = (stem(shell) === "cmd" && /(?:"([^"]+\.exe)"|([^\s"]+\.exe))/i.exec(parameters)) || [];
  return quoted || plain || shell;
};

/**
 * The form as the user has set it. Where there is no more than a shell, or what an earlier
 * version has saved, the rest is that of the preset that starts the same program.
 */
export function ownForm() {
  const value = (field) => process.env[`SSH_REMOTE_MCP_${FIELDS[field]}`];
  const form = {};
  for (const field of Object.keys(FIELDS)) form[field] = value(field) || "";
  if (value("lineEnd") !== undefined) return form;
  const shell = form.shell.trim() || "powershell.exe";
  const known = presets.find(({ form }) => form.writeToFile === "true" && stem(programOf(form)) === stem(shell));
  if (!known) return { ...form, shell };
  const program = programOf(known.form);
  if (program === known.form.shell) return { ...known.form, shell };
  // One of the usual shells, which is not said to be on Windows.
  if (!onlyOnWindows(shell)) return { ...presetFor("unix-file"), shell };
  return { ...known.form, parameters: known.form.parameters.replace(program, () => shell.replace(/^"|"$/g, "")) };
}

/** Whether a computer without Windows cannot have this program. */
const onlyOnWindows = (shell) => /\\|\.exe\s*"?$/i.test(shell);

/** The form for a computer with this `platform`. */
export function formFor(platform) {
  const form = ownForm();
  return platform !== "windows" && onlyOnWindows(form.shell) ? presetFor("unix-file") : form;
}

// ----------------------------------------------------------------- macros --

// As in Visual Studio 2019. The one name with brackets is ProgramFiles(x86).
const MACRO = /\$\(((?!\d)[\w-]+(?:\(x86\))?)\)/gi;
const texts = (form) => Object.keys(FIELDS).map((field) => form[field]);
const mentions = (text, name) => [...text.matchAll(MACRO)].some(([, found]) => found.toUpperCase() === name);

/** `text` with every macro replaced by its value, those of the environment by that of the other computer. */
function expand(text, own, environment) {
  const plain = (part) => part.split("%24(").join("$(");
  let result = "";
  let from = 0;
  for (const { 0: all, 1: name, index } of text.matchAll(MACRO)) {
    const key = name.toUpperCase();
    const value = own[key] !== undefined ? own[key] : environment[key];
    result += plain(text.slice(from, index)) + (value === undefined ? "" : value);
    from = index + all.length;
  }
  return result + plain(text.slice(from));
}

const OWN = ["RNG", "CHATDIR", "PIPE", "COMMANDFILE", "COMMANDEXT", "EMPTYFILE"];

/** The environment variables the form asks for. */
export const variables = (form) => [...new Set(texts(form).flatMap((text) => [...text.matchAll(MACRO)].map(([, name]) => name)))].filter((name) => !OWN.includes(name.toUpperCase()));

/** Digits only: they go through every shell and code page as they are. */
export const randomNumber = () => Array.from({ length: 2 }, () => BigInt(`0x${randomBytes(8).toString("hex")}`).toString().padStart(20, "0")).join("");

/** What stays the same in a shell from its start to its end. */
const number = randomNumber();

/** In the arguments of the shell, whoever starts it puts the number of the pipe in place of this. */
export const PIPE = "\u0001PIPE\u0001";

/** For the folder of the files, where only the other computer knows it. */
export const FOLDER = "\u0001FOLDER\u0001";

const LINE_ENDS = { lf: "\n", crlf: "\r\n", cr: "\r" };

/**
 * A form for one computer. `environment` has the variables there, their names in
 * capitals, `folder` is the one the shell starts in, and `files` that for the files.
 */
export class Terminal {
  constructor(form, platform, { environment = {}, folder = "", files = FOLDER } = {}) {
    this.form = form;
    this.environment = environment;
    const end = platform === "windows" ? "\\" : "/";
    this.folder = folder.replace(/[\\/]+$/, "") + end;
    this.files = files + end;
    this.inFile = form.writeToFile === "true";
    this.wantsEmptyFile = [form.initialize, form.prefix, form.postfix].some((text) => mentions(text, "EMPTYFILE"));
    /** Whether the shell stays for the next command. */
    this.stays = this.frame("0").terminator !== "";
  }

  expand(text, own) {
    return expand(text, { CHATDIR: this.folder, ...own }, this.environment);
  }

  /** The program and the rest of its command line. */
  program() {
    const own = { RNG: number, PIPE };
    return { program: this.expand(this.form.shell, own).trim().replace(/^"(.*)"$/, "$1").trim(), parameters: this.expand(this.form.parameters, own).trim() };
  }

  /** `text` with all its lines ending as the user has set, also the last one. */
  lines(text) {
    const end = LINE_ENDS[this.form.lineEnd] || "\n";
    return text && text.replace(/\r\n?/g, "\n").replace(/\n?$/, "\n").replace(/\n/g, end);
  }

  /** The form for the command with this number. */
  frame(random) {
    const file = `${this.files}jan-${random}`;
    const own = { RNG: random, COMMANDFILE: file, COMMANDEXT: this.form.commandExt, EMPTYFILE: `${file}-empty` };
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
    if (this.wantsEmptyFile) {
      const name = `jan-${random}-empty`;
      files.push({ name, text: "" });
      if (frame.interrupt) answer = { name, text: this.lines(frame.interrupt) };
    }
    const parts = [isNew ? frame.initialize : "", frame.prefix, this.inFile || command === undefined ? "" : command, frame.postfix];
    return {
      lines: parts.filter(Boolean).map((part) => this.lines(part)).join(""),
      terminator: frame.terminator,
      /** The lines with the terminator in them, unless there is nothing else. */
      shown: `${frame.prefix}\n${frame.postfix}`.split("\n").map((line) => line.trim()).filter((line) => line.includes(frame.terminator) && line !== frame.terminator),
      files,
      /** What to write to which of them on Ctrl+C. */
      answer,
    };
  }
}

// ------------------------------------------------- what the model is told --

/** What to call the shell where the model reads of it. */
export const shellOn = (platform, login) => {
  return programOf(formFor(platform)).replace(/\$\(SHELL\)/gi, login || "the login shell").replace(MACRO, "%$1%");
};

/** What the settings say about writing commands. A client in which the user can edit the rest needs to know, see NOTE in settings.js. */
export function note() {
  const form = ownForm();
  const own = expand(form.instructions, {}, {}).trim();
  return [own, onlyOnWindows(form.shell) && "If that computer does not run Windows, they run in its login shell instead: write the syntax of a POSIX shell then."].filter(Boolean).join(" ");
}

/** What the model is told of it before it writes a command. */
export function syntax(isJob = false) {
  const form = ownForm();
  const parts = [note()];
  if (!isJob) parts.push(form.terminator ? "The shell starts in a folder of this conversation, which is deleted together with it, and stays for the next command, with the folder and the variables this one has set." : "Every command gets a shell of its own.");
  return parts.filter(Boolean).join(" ");
}
