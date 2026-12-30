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

/** How long to wait for what may come after the terminator, such as a prompt, so that it is not taken for output of the next command. */
const PAUSE = 200;
/** How long the rest of the output may take after the shell itself has ended. */
const GRACE = 1000;
/** How long a command may take to end after Ctrl+C when its time is up. */
const MERCY = 5000;
/** A connection has room for about ten things at a time, and the files need some, too. */
const MOST_SHELLS = 5;

const NEW_SHELL = "[new shell]\n";
const SETTINGS = "How it is started and talked to is set in Settings > MCP Servers > ssh. Tell the user.";

/** Where the line begins that `at` is in. */
const lineStart = (text, at) => (at > 0 ? text.lastIndexOf(10, at - 1) + 1 : 0);

/** Finds the end of the output in what the shell writes. */
class Search {
  /** With `echoes`, no line is passed on before it is known whether it is one the shell has read. */
  constructor({ terminator, shown }, echoes) {
    this.terminator = Buffer.from(terminator);
    this.shown = shown.map((line) => Buffer.from(line.slice(0, line.indexOf(terminator)))).filter(({ length }) => length > 0);
    this.echoes = echoes;
    this.held = Buffer.alloc(0);
    /** Whether the terminator was there. */
    this.found = false;
    /** Whether that was the shell showing what it had read. */
    this.echoed = false;
    /** Whether nothing more is to come. Not every shell lets one know. */
    this.over = false;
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
        let end = held.length - begun;
        // No more than this much of a line is waited for.
        if (this.echoes) end = Math.max(lineStart(held, end), end - 4096);
        if (end > 0) output(held.slice(0, end));
        this.held = held.slice(end);
        return;
      }
      this.found = true;
      // The command has ended, too, if the shell shows that it reads what comes after it.
      const start = lineStart(held, at);
      const line = held.slice(start, at);
      this.echoed = this.shown.some((begin) => line.length >= begin.length && line.slice(line.length - begin.length).equals(begin));
      const end = this.echoed ? start : at;
      if (end > 0) output(held.slice(0, end));
      this.held = held.slice(at + terminator.length);
    }
    // One that shows what it reads has yet to print it, and then a prompt.
    this.over = !this.echoes && !this.echoed && this.held.includes(10);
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
  const began = new Search(start, true);
  began.read(text, () => {});
  if (began.found) {
    text = began.held;
    // What it shows of the terminator is followed by the terminator.
    const again = began.echoed ? text.indexOf(began.terminator) : -1;
    if (again >= 0) text = text.slice(again + began.terminator.length);
    text = text.slice(text.indexOf(10) + 1);
  }
  const parts = [];
  const search = new Search(command, true);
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
    /** Whether it shows what it reads. Assumed until it is known. */
    this.echoes = true;
    this.isReady = false;
    remote.onData = (data) => this.reader && this.reader(data);
    remote.onEnd = () => this.ended && this.ended();
  }

  get runs() {
    return !this.remote.hasEnded;
  }

  /** Give it something to read, and read what it prints in return. Says "all", "ended" or "late". */
  say(text, milliseconds, output) {
    return new Promise((resolve) => {
      const search = new Search(text, this.echoes);
      let last;
      let late;
      const finish = (said) => {
        clearTimeout(last);
        clearTimeout(late);
        this.reader = this.ended = undefined;
        search.finish(output);
        this.echoes = search.echoed || (this.echoes && this.isReady);
        resolve(said);
      };
      const check = () => {
        if (search.over) return finish(this.runs ? "all" : "ended");
        if (this.remote.isClosed) return finish("ended");
        if (!last && search.found) last = setTimeout(() => finish(this.runs ? "all" : "ended"), PAUSE);
        else if (!last && !this.runs) last = setTimeout(() => finish("ended"), GRACE);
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
    const said = await this.say(this.terminal.text(true), seconds * 1000, (data) => {
      printed = (printed + data).slice(-4096); // enough for an error message
    });
    if (said === "all") {
      this.isReady = true;
      return;
    }
    this.remote.close();
    const what =
      said === "late"
        ? `did not print the terminator \`${this.terminal.form.terminator}\` within ${seconds} seconds after its start`
        : `ended ${this.remote.code === undefined ? "" : `with exit code ${this.remote.code} `}right after its start`;
    throw new Error(`The command was not run, because the shell ${what}. ${SETTINGS} It printed ${printed.trim() ? `:\n${printed.trim()}` : "nothing."}`);
  }

  /** Runs a command. Gives what there is to say about its end, if there is anything. */
  async run(command, output) {
    const text = this.terminal.text(!this.terminal.stays, command);
    this.answer = text.answer;
    let end = "";
    if (this.terminal.stays) {
      const said = await this.say(text, 0, output);
      if (said === "ended") end = this.remote.code === undefined ? "[terminated by signal]" : `[exit ${this.remote.code}]`;
    } else {
      // There is nothing to tell the end by but that of the shell itself.
      await new Promise((resolve) => {
        this.reader = output;
        this.ended = () => (this.remote.isClosed ? resolve() : setTimeout(resolve, GRACE));
        this.remote.write(text);
        this.remote.endInput();
        if (!this.runs) this.ended();
      });
      this.reader = this.ended = undefined;
      end = this.remote.code === undefined ? "[terminated by signal]" : `[exit ${this.remote.code}]`;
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
    throw new Error(`Not run: ${shells.all.size} commands are still running on that computer, which is as many as one connection takes. Wait for one of them, or stop it.`);
  }
  const form = formFor(conn.environment.platform);
  const { folder, ascii } = await chatFolder(conn);
  const environment = await environmentOf(conn, variables(form));
  const remote = await openShell(conn);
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
    setTimeout(done, MERCY);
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
        output(Buffer.from(NEW_SHELL));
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
        }, MERCY);
      }, seconds * 1000);
    });
    const end = await Promise.race([running, late]);
    if (isLate) throw new Error(`Command timed out after ${seconds}s, and was ${shell.runs ? "stopped with Ctrl+C" : "ended together with its shell"}`);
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
