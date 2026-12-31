// The shell a conversation keeps on each computer it is connected to. Commands are written
// to it one after the other, as in a terminal, so the folder and the variables one of them
// sets are there for the next. As in Jan's own shell: src-tauri/plugins/tauri-plugin-agent-
// tools/src/tools/session.rs.
//
// A shell belongs to its connection and ends with it. It may also end itself, with `exit`;
// the next command then starts another. While a command goes on that the client no longer
// waits for, the next one gets a new shell, and the old one ends with its command. What has
// to be done to run a command, and to tell where its output ends, says terminal.js.
import { chatFolder } from "./chat-folder.js";
import { formFor, Terminal, variables } from "./terminal.js";
import { limits } from "./settings.js";
import { environmentOf, openShell } from "./remote-shell.js";
import { said } from "./said.js";

/** A connection has room for about ten things at a time, and the files need some, too. */
const MOST_SHELLS = 5;


/** Finds the end of the output in what the shell writes. */
class Search {
  constructor({ terminator }) {
    this.terminator = Buffer.from(terminator);
    /** Read, but not passed on. */
    this.held = Buffer.alloc(0);
    /** Whether the terminator was there. */
    this.found = false;
  }

  read(data, output) {
    this.held = Buffer.concat([this.held, data]);
    const { held, terminator } = this;
    if (!this.found) {
      const at = held.indexOf(terminator);
      if (at < 0) {
        // What could be the beginning of it.
        let begun = Math.min(terminator.length - 1, held.length);
        while (begun > 0 && !held.slice(held.length - begun).equals(terminator.slice(0, begun))) begun--;
        const end = held.length - begun;
        if (end > 0) output(held.slice(0, end));
        this.held = held.slice(end);
        return;
      }
      this.found = true;
      if (at > 0) output(held.slice(0, at));
      this.held = held.slice(at + terminator.length);
    }
  }

  /** What has come after the line with the terminator, or undefined if that has not ended yet. */
  get rest() {
    const end = this.found ? this.held.indexOf(10) : -1;
    return end < 0 ? undefined : this.held.slice(end + 1);
  }

  /** There is no more to come. */
  finish(output) {
    if (!this.found && this.held.length > 0) output(this.held);
    this.held = Buffer.alloc(0);
  }
}

/**
 * What a command has printed, of `log`, that of a shell which has first read `start`, then
 * `command`, and whether the shell has come to the end of the command.
 */
export function ofJob(log, [start, command]) {
  let text = Buffer.from(log);
  const began = new Search(start);
  began.read(text, () => {});
  if (began.found) text = began.rest || Buffer.alloc(0);
  const parts = [];
  const search = new Search(command);
  search.read(text, (part) => parts.push(part));
  search.finish((part) => parts.push(part));
  return { text: Buffer.concat(parts).toString(), isOver: search.found };
}

class Shell {
  constructor(terminal, remote) {
    this.terminal = terminal;
    this.remote = remote;
    /** The command it is at, or undefined. */
    this.job = undefined;
    /** Whether it prints something after the line with the terminator, such as a prompt. Assumed until it is known. */
    this.prompts = true;
    remote.onData = (data) => this.reader && this.reader(data);
    remote.onEnd = () => this.ended && this.ended();
  }

  get runs() {
    return !this.remote.hasEnded;
  }

  /** Give it something to read, and read what it prints in return. Says "all", "ended" or "late". */
  say(text, milliseconds, output) {
    return new Promise((resolve) => {
      const search = new Search(text);
      let last;
      let late;
      const finish = (said) => {
        clearTimeout(last);
        clearTimeout(late);
        this.reader = this.ended = undefined;
        if (search.rest && search.rest.length === 0) this.prompts = false;
        search.finish(output);
        resolve(said);
      };
      const check = () => {
        if (search.rest && !this.prompts) return finish(this.runs ? "all" : "ended");
        if (this.remote.isClosed) return finish("ended");
        if (!last && search.found) last = setTimeout(() => finish(this.runs ? "all" : "ended"), limits.terminatorMilliseconds);
        else if (!last && !this.runs) last = setTimeout(() => finish("ended"), limits.endMilliseconds);
      };
      if (milliseconds) late = setTimeout(() => finish("late"), milliseconds);
      this.reader = (data) => {
        search.read(data, output);
        check();
      };
      this.ended = check;
      this.remote.write(text);
      check();
    });
  }

  /** Initialize it, see whether it does what it is set to, and pass over its greeting. */
  async start() {
    let printed = "";
    const seconds = limits.whileConnecting(30);
    const answer = await this.say(this.terminal.text(true), seconds * 1000, (data) => {
      printed = (printed + data).slice(-4096); // enough for an error message
    });
    if (answer === "all") return;
    this.remote.close();
    const what =
      answer === "late"
        ? `did not print the terminator \`${this.terminal.form.terminator}\` within ${seconds} seconds after its start`
        : `ended ${this.remote.code === undefined ? "" : `with exit code ${this.remote.code} `}right after its start`;
    throw new Error(said("shellNotReady", { PROBLEM: what, PRINTED: printed.trim() ? `It printed:\n${printed.trim()}` : "It printed nothing." }));
  }

  /** What to say of its own end. */
  ending() {
    return this.remote.code === undefined ? said("terminated") : said("exitCode", { CODE: this.remote.code });
  }

  /** Runs a command. Gives what there is to say about its end, if there is anything. */
  async run(command, output) {
    const text = this.terminal.text(!this.terminal.stays, command);
    this.answer = text.answer;
    let end = "";
    if (this.terminal.stays) {
      if ((await this.say(text, 0, output)) === "ended") end = this.ending();
    } else {
      // There is nothing to tell the end by but that of the shell itself.
      await new Promise((resolve) => {
        this.reader = output;
        this.ended = () => (this.remote.isClosed ? resolve() : setTimeout(resolve, limits.endMilliseconds));
        this.remote.write(text);
        this.remote.endInput();
        if (!this.runs) this.ended();
      });
      this.reader = this.ended = undefined;
      end = this.ending();
    }
    this.answer = undefined;
    if (this.remote.error) throw this.remote.error;
    this.remote.remove(text.files);
    return end;
  }

  /** Presses Ctrl+C, with the answer at hand to what the shell may ask then. */
  interrupt() {
    this.remote.interrupt(this.answer);
  }

  close() {
    this.remote.close();
  }
  kill() {
    this.remote.kill();
  }
}

/** The shells of a connection: the one for the next command, and all of them. */
const shellsOf = (conn) => conn.janShells || (conn.janShells = { current: undefined, all: new Set(), turn: Promise.resolve() });

async function start(conn, shells) {
  for (const shell of shells.all) if (!shell.runs) shells.all.delete(shell);
  if (shells.all.size >= MOST_SHELLS) {
    throw new Error(said("tooManyShells", { SHELLS: shells.all.size }));
  }
  const form = formFor(conn.environment.platform);
  const { folder, ascii } = await chatFolder(conn);
  const remote = await openShell(conn);
  const environment = await environmentOf(conn, variables(form), remote);
  const terminal = new Terminal(form, conn.environment.platform, { environment, folder: ascii, files: remote.files });
  const shell = new Shell(terminal, remote);
  shells.all.add(shell);
  try {
    await remote.start({ ...terminal.program(), folder });
    if (terminal.stays) await shell.start();
  } catch (error) {
    remote.close();
    shells.all.delete(shell);
    throw remote.error || error;
  }
  return shell;
}

/**
 * Runs a command in the shell of the connection. `output` gets what it prints, and `call` says
 * when the client no longer waits for it. After so many `seconds`, it is stopped with Ctrl+C.
 */
export async function runInShell(conn, command, { output, call, seconds, signal }) {
  const shells = shellsOf(conn);
  // Commands wait for each other, as long as there is somebody who waits for the one before.
  const before = shells.turn;
  let done;
  const mine = new Promise((resolve) => (done = resolve));
  shells.turn = before.then(() => mine);
  call.onLeft(done);
  let shell;
  let timer;
  let given = () => {};
  const stop = () => {
    given();
    if (shell) shell.interrupt();
    // There may be one that does not mind.
    setTimeout(done, limits.interruptSeconds * 1000);
  };
  signal.addEventListener("abort", stop);
  try {
    await Promise.race([before, new Promise((resolve) => (given = resolve))]);
    if (signal.aborted) throw new Error("aborted");
    if (shells.current && (shells.current.job || !shells.current.runs)) shells.current = undefined;
    shell = shells.current;
    if (!shell) {
      shell = await start(conn, shells);
      if (shell.terminal.stays) {
        shells.current = shell;
        const note = said("newShell");
        if (note) output(Buffer.from(`${note}\n`));
      }
    }
    if (signal.aborted) throw new Error("aborted");
    shell.job = command;
    let isLate = false;
    let hasPrinted = false;
    const running = shell.run(command, (data) => {
      hasPrinted = true;
      output(data);
    });
    const late = new Promise((resolve) => {
      if (!(seconds > 0)) return;
      timer = setTimeout(() => {
        isLate = true;
        stop();
        timer = setTimeout(() => {
          shell.kill();
          resolve();
        }, limits.interruptSeconds * 1000);
      }, seconds * 1000);
    });
    const end = await Promise.race([running, late]);
    if (isLate) throw new Error(said(shell.runs ? "timedOut" : "timedOutForGood", { SECONDS: seconds }));
    if (end) output(Buffer.from(hasPrinted ? `\n${end}` : end));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    done();
    if (shell) {
      shell.job = undefined;
      // Whoever came in the meantime has got another one.
      if (shell !== shells.current) shell.close();
      if (!shell.runs) shells.all.delete(shell);
    }
  }
}

/** Ends the shells of a connection, and the commands that run in them. */
export async function closeShells(conn) {
  if (!conn.janShells) return;
  await Promise.all([...conn.janShells.all].map(({ job, remote }) => (job ? remote.kill() : remote.close())));
}
