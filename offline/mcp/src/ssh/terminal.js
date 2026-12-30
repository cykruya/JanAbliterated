// How the shell on the other computer is started and talked to, as the user has set it on
// the settings page. The form is that of Settings > Shell in Jan, and works in the same
// way: src-tauri/plugins/tauri-plugin-agent-tools/src/tools/terminal.rs.
//
// It is one form for every computer there is. One that names a program only Windows has
// is of no use elsewhere; there, the preset for Unix is taken instead.
import { randomBytes } from "crypto";
import windowsPresets from "../../../../src-tauri/plugins/tauri-plugin-agent-tools/shell-presets.json";

/** For Linux, macOS and the like: works in every POSIX shell, so in the login shell, too. */
const unixPreset = {
  id: "unix",
  name: "Linux / macOS",
  shell: "$(SHELL)",
  parameters: "",
  initialize: [
    `jan_read() { JAN_TEXT=; while IFS= read -r JAN_LINE; do JAN_TEXT="$JAN_TEXT$JAN_LINE`,
    `"; done; }`,
    // Ctrl+C ends the loop the command is in, and not the shell.
    "trap 'JAN_STOPPED=130; break 999' INT",
  ],
  prefix: ["jan_read <<'$(RNG)'"],
  postfix: [
    "$(RNG)",
    "JAN_STOPPED=",
    "(exit ${JAN_EXIT:-0})",
    'for JAN_ONCE in 1; do eval "$JAN_TEXT" </dev/null; done',
    "{",
    "  JAN_EXIT=$?",
    "  JAN_EXIT=${JAN_STOPPED:-$JAN_EXIT}",
    "  echo",
    '  echo "Exit code: $JAN_EXIT"',
    "  echo JANCMDSTREAMTERMINATOR$(RNG)JANCMDSTREAMTERMINATOR",
    "} 2>/dev/null",
  ],
  terminator: "JANCMDSTREAMTERMINATOR$(RNG)JANCMDSTREAMTERMINATOR",
  interrupt: [],
};

/** The fields of the form, each with the variable that holds it. */
export const FIELDS = {
  shell: "SHELL",
  parameters: "PARAMETERS",
  initialize: "INITIALIZE",
  prefix: "PREFIX",
  postfix: "POSTFIX",
  terminator: "TERMINATOR",
  interrupt: "INTERRUPT",
};

const joined = ({ id, name, ...fields }) => {
  const form = {};
  for (const field of Object.keys(FIELDS)) form[field] = [].concat(fields[field]).join("\n");
  return form;
};

/** What the settings page suggests: `[{ id, name, form }]`. */
export const presets = [...windowsPresets, unixPreset].map((preset) => ({ id: preset.id, name: preset.name, form: joined(preset) }));
const presetFor = (id) => presets.find((preset) => preset.id === id).form;

const stem = (program) => program.trim().replace(/^"|"$/g, "").split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, "");

/** The form as the user has set it. With no more than a shell, as in earlier versions, the rest is that of its preset. */
export function ownForm() {
  const value = (field) => process.env[`SSH_REMOTE_MCP_${FIELDS[field]}`];
  const form = {};
  for (const field of Object.keys(FIELDS)) form[field] = value(field) || "";
  if (Object.keys(FIELDS).some((field) => field !== "shell" && value(field) !== undefined)) return form;
  const shell = form.shell.trim() || "powershell.exe";
  const name = stem(shell);
  const preset = /^(sh|zsh|dash|ash|ksh|mksh)$/.test(name) || (name === "bash" && !onlyOnWindows(shell)) ? "unix" : name;
  const known = presets.find(({ id }) => id === preset);
  return { ...(known ? known.form : form), shell };
}

/** Whether a computer without Windows cannot have this program. */
const onlyOnWindows = (shell) => /\\|\.exe\s*"?$|^\s*(powershell|cmd)\s*$/i.test(shell);

/** The form for a computer with this `platform`. */
export function formFor(platform) {
  const form = ownForm();
  return platform !== "windows" && onlyOnWindows(form.shell) ? presetFor("unix") : form;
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

const OWN = ["RNG", "CHATDIR", "PIPE", "BATCHFILE", "EMPTYFILE"];

/** The environment variables the form asks for. */
export const variables = (form) => [...new Set(texts(form).flatMap((text) => [...text.matchAll(MACRO)].map(([, name]) => name)))].filter((name) => !OWN.includes(name.toUpperCase()));

/** Digits only: they go through every shell and code page as they are. */
export const randomNumber = () => Array.from({ length: 2 }, () => BigInt(`0x${randomBytes(8).toString("hex")}`).toString().padStart(20, "0")).join("");

/** What stays the same in a shell from its start to its end. */
const number = randomNumber();

/** In the arguments of the shell, whoever starts it puts the number of the pipe in place of this. */
export const PIPE = "\u0001PIPE\u0001";

/**
 * A form for one computer. `environment` has the variables there, their names in
 * capitals, and `folder` is the one the shell starts in.
 */
export class Terminal {
  constructor(form, platform, { environment = {}, folder = "" } = {}) {
    this.form = form;
    this.isWindows = platform === "windows";
    this.environment = environment;
    const end = this.isWindows ? "\\" : "/";
    this.folder = folder.replace(/[\\/]+$/, "") + end;
    this.inFile = mentions(form.prefix, "BATCHFILE") || mentions(form.postfix, "BATCHFILE");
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

  /** Where the shell finds a file in the folder for temporary files, which it has in a variable. */
  path(file) {
    return this.isWindows ? `%JAN_FOLDER%\\${file}` : `$JAN_FOLDER/${file}`;
  }

  /** The form for the command with this number. */
  frame(random) {
    const own = { RNG: random, BATCHFILE: this.path(`jan-${random}.cmd`), EMPTYFILE: this.path(`jan-${random}.in`) };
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
    if (this.inFile) {
      // Which cmd looks for labels in, and may miss them without these line ends.
      const lines = (command || "").replace(/\r?\n/g, "\n").replace(/\n$/, "").split("\n");
      files.push({ name: `jan-${random}.cmd`, text: command ? lines.map((line) => `${line}\r\n`).join("") : "" });
    }
    let answer;
    if (this.wantsEmptyFile) {
      const name = `jan-${random}.in`;
      files.push({ name, text: "" });
      const end = this.isWindows ? "\r\n" : "\n";
      if (frame.interrupt) answer = { name, text: frame.interrupt.split(/\r?\n/).map((line) => line + end).join("") };
    }
    const parts = [isNew ? frame.initialize : "", frame.prefix, this.inFile || command === undefined ? "" : command, frame.postfix];
    return {
      lines: parts.filter(Boolean).map((part) => part.replace(/\r\n/g, "\n").replace(/\n?$/, "\n")).join(""),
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

const KINDS = { powershell: "powershell", pwsh: "pwsh", cmd: "cmd", bash: "posix", sh: "posix", zsh: "posix", dash: "posix", ash: "posix", ksh: "posix", mksh: "posix", python: "python", python3: "python", py: "python" };

/** What to call the shell where the model reads of it. */
export const shellOn = (platform, login) => {
  const { shell } = formFor(platform);
  return shell.replace(/\$\(SHELL\)/gi, login || "the login shell").replace(MACRO, "%$1%");
};

/** What the model is told of it before it writes a command. */
export function syntax(isJob = false) {
  const form = ownForm();
  const program = shellOn("windows");
  const kind = Object.prototype.hasOwnProperty.call(KINDS, stem(form.shell)) ? KINDS[stem(form.shell)] : "other";
  const isBatch = [form.prefix, form.postfix].some((text) => mentions(text, "BATCHFILE"));
  const windows = {
    powershell: "runs in Windows PowerShell 5.1: write PowerShell syntax. It has no `&&`, `||`, `??` or `? :`; to go on only after success, use `if ($?) { ... }`",
    pwsh: "runs in PowerShell 7: write PowerShell syntax",
    cmd: isBatch ? "runs in cmd.exe, as a batch file: write batch syntax, with `%%i` in `for`" : "is typed into cmd.exe: write what one would type at the Command Prompt, with `%i` in `for`",
    posix: `runs in \`${program}\`: write the syntax of that shell, with forward slashes in paths`,
    python: "runs in Python: write Python code",
    other: `goes to the standard input of \`${program}\`: write what that program reads there`,
  }[kind];
  const others = onlyOnWindows(form.shell) || /^\$\(SHELL\)$/i.test(form.shell.trim()) ? "On any other computer, it runs in the login shell" : `On any other computer, it runs in \`${program}\``;
  if (isJob) return `On a Windows computer the command ${windows}. ${others}.`;
  const stays = form.terminator ? "The shell stays for the next command, with the folder and the variables this one has set" : "Every command gets a shell of its own";
  return `On a Windows computer the command ${windows}. ${others}. ${stays}.`;
}
