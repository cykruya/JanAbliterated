// The shells of a conversation. The model opens them, and says which of them a command is for:
// each has a handle, a number that no other one of that conversation gets. Commands are written
// to it one after the other, as in a terminal, so the folder and the variables one of them sets
// are there for the next. As in Jan's own: src-tauri/plugins/tauri-plugin-agent-tools/src/tools/
// session.rs.
//
// Each has a connection of its own, and what is done with files goes over another one. It stays
// until it ends itself, with `exit`, say, or until the user or the model closes the connection to
// that computer, or the conversation is over. What has to be done to run a command, and to tell
// where its output ends, says terminal.js.
import { chatFolder } from "./chat-folder.js";
import { here } from "./chats.js";
import { identityOf, isRefused } from "./connection.js";
import { Printed } from "./progress.js";
import { Terminal, variables } from "./terminal.js";
import { limits, modelDecides } from "./settings.js";
import { environmentOf, openShell } from "./remote-shell.js";
import { said } from "./said.js";
import { within } from "./remote.js";
import { withNote } from "../lib/said.js";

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

class Shell {
  constructor(terminal, remote) {
    this.terminal = terminal;
    this.remote = remote;
    /** The command it is at, `{ command, call, started, ended }`, or undefined. */
    this.job = undefined;
    /** What it prints while it is at none: of programs in the background, say. */
    this.idle = new Printed(limits.outputBytes);
    /** The commands that wait for that, and when it is the turn of the next one. */
    this.next = [];
    this.turn = Promise.resolve();
    this.lastUsedAt = Date.now();
    /** Whether it prints something after the line with the terminator, such as a prompt. Assumed until it is known. */
    this.prompts = true;
    remote.onData = (data) => (this.reader ? this.reader(data) : this.idle.add(data));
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

  /** What the shell reads for a command, or for none, as long as it `isNew`. */
  async text(...what) {
    await this.remote.renew();
    this.terminal.filesIn(this.remote.files, this.remote.conn.environment.platform);
    return this.terminal.text(...what);
  }

  /** Initialize it, see whether it does what it is set to, and pass over its greeting. */
  async start() {
    let printed = "";
    const seconds = limits.whileConnecting(30);
    const answer = await this.say(await this.text(true), seconds * 1000, (data) => {
      printed = (printed + data).slice(-4096); // enough for an error message
    });
    if (answer === "all") return;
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
    const text = await this.text(!this.terminal.stays, command);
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
  async interrupt() {
    await this.remote.interrupt(this.answer);
  }

  close() {
    return this.remote.close();
  }
  kill() {
    return this.remote.kill();
  }
}

/** Starts one on the computer of `conn`. */
async function start(conn) {
  const form = conn.janForm;
  const folder = await chatFolder(conn);
  const remote = await openShell(conn);
  try {
    const environment = await environmentOf(conn, variables(form), remote);
    const terminal = new Terminal(form, conn.environment.platform, { environment, folder: folder && (await remote.ascii(folder)), files: remote.files });
    const shell = new Shell(terminal, remote);
    await remote.start({ ...terminal.program(), folder });
    if (terminal.stays) await shell.start();
    return shell;
  } catch (error) {
    await remote.close();
    throw remote.error || error;
  }
}

/** Starts one to see whether the form is right for that, and ends it. */
export const tryShell = async (conn) => (await start(conn)).close();

/** `conn`, but whatever runs there does so over the connection of `client`. */
const over = (conn, client) => new Proxy(conn, { get: (all, name) => (name === "client" ? client : all[name]) });

/** Ends it, together with the command it is at if it `isNow`, and its connection. Says whether it is certain that nothing is left of it. */
async function end(shell, isNow) {
  const isCertain = await (isNow ? shell.kill() : shell.close());
  await shell.client.dispose().catch(() => {});
  return isCertain;
}

/** Those of the conversation that run, by their handles. */
function running() {
  const { shells } = here();
  for (const [handle, shell] of shells) {
    if (!shell || shell.runs || shell.job) continue;
    shells.delete(handle);
    end(shell).catch(() => {});
  }
  return shells;
}

/** What it is at, and a line for each command that waits there. The model knows of the computer only if it has chosen it. */
function state(handle, { job, next, target }) {
  const values = { SHELL: handle, COMPUTER: modelDecides() ? ` on ${target}` : "" };
  if (!job) return said("shellIsFree", values);
  const short = (command) => command.trim().split("\n")[0].slice(0, 80);
  const now = said("shellRuns", { ...values, SECONDS: Math.floor((Date.now() - job.started) / 1000), COMMAND: short(job.command) });
  return [now, ...next.map((command) => said("shellQueue", { ...values, COMMAND: short(command) }))].filter(Boolean).join("\n");
}

/** What the model is told of all of them, a line for each. */
export function listShells() {
  const open = [...running()].filter(([, shell]) => shell);
  return open.length > 0 ? open.map((one) => state(...one)).join("\n") : said("noShells");
}

/** One that runs, or an error that says which ones do. */
export function shellWith(handle) {
  const shell = running().get(handle);
  if (!shell) throw new Error(said("noSuchShell", { SHELL: handle, SHELLS: listShells() }));
  return shell;
}

/** Opens one on the computer of `conn`, and gives its handle. */
export async function newShell(pool, conn) {
  const chat = here();
  const { shells } = chat;
  if (running().size >= limits.mostShells) throw new Error(said("tooManyShells", { MOST: limits.mostShells, SHELLS: listShells() }));
  const handle = ++chat.lastHandle;
  // Its place, for as long as it starts.
  shells.set(handle, undefined);
  let client;
  try {
    client = await pool.another(conn);
    const shell = await start(over(conn, client));
    Object.assign(shell, { client, conn, target: conn.parsed.raw });
    if (!shells.has(handle)) {
      await end(shell, true);
      throw new Error("The connection was closed.");
    }
    shells.set(handle, shell);
    return handle;
  } catch (error) {
    shells.delete(handle);
    if (client) await client.dispose().catch(() => {});
    throw error;
  }
}

/**
 * Runs a command in the shell with this handle, once those before it have ended. `output` gets
 * what it prints, and `call` says so if it is asked before that. After so many `seconds`, it is
 * stopped with Ctrl+C.
 */
export async function runInShell(handle, command, { output, call, seconds, signal }) {
  const shell = shellWith(handle);
  const before = shell.turn;
  let done;
  const mine = new Promise((resolve) => (done = resolve));
  shell.turn = before.then(() => mine);
  let timer;
  let given = () => {};
  let ended;
  let job;
  const stop = () => {
    given();
    if (job) shell.interrupt().catch(() => {});
  };
  signal.addEventListener("abort", stop);
  try {
    // An object, as another one may be the same.
    const place = new String(command);
    if (shell.job || shell.next.length > 0) call.waits = () => said("commandWaits", { SHELL: handle });
    shell.next.push(place);
    await Promise.race([before, new Promise((resolve) => (given = resolve))]);
    shell.next.splice(shell.next.indexOf(place), 1);
    call.waits = undefined;
    if (signal.aborted) throw new Error("aborted");
    if (!shell.runs) throw new Error(said("shellGone"));
    job = { command, call, started: Date.now(), ended: new Promise((resolve) => (ended = resolve)) };
    shell.job = job;
    let isLate = false;
    let hasPrinted = false;
    const result = shell.run(command, (data) => {
      hasPrinted = true;
      output(data);
    });
    const late = new Promise((resolve) => {
      if (!(seconds > 0)) return;
      timer = setTimeout(() => {
        isLate = true;
        stop();
        timer = setTimeout(() => {
          shell.kill().then(resolve, resolve);
        }, limits.interruptSeconds * 1000);
      }, seconds * 1000);
    });
    const last = await Promise.race([result, late]);
    if (isLate) throw new Error(said(shell.runs ? "timedOut" : "timedOutForGood", { SECONDS: seconds }));
    if (last) output(Buffer.from(hasPrinted ? `\n${last}` : last));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    if (job) {
      shell.job = undefined;
      shell.lastUsedAt = Date.now();
      ended();
    }
    done();
    running();
  }
}

/**
 * What the shell with this handle has printed since the model has last heard of it, and whether
 * it is at a command. That has so many `seconds` to end. With `isStopped`, Ctrl+C is pressed first.
 */
export async function lookAtShell(handle, { isStopped, seconds, signal }) {
  const shell = shellWith(handle);
  const { job } = shell;
  if (!job) return withNote(shell.idle.take(false).trimEnd(), state(handle, shell), "\n\n");
  if (isStopped) await shell.interrupt();
  const isLeft = new Promise((resolve) => signal.addEventListener("abort", resolve));
  if (seconds > 0) await within(seconds * 1000, Promise.race([job.ended, isLeft]));
  // The call that has given it the command says the rest once that has ended.
  if (shell.job !== job) return shell.runs ? state(handle, shell) : said("shellHasEnded", { SHELL: handle });
  const now = isStopped ? said("notStopped", { SHELL: handle, SECONDS: seconds }) : state(handle, shell);
  return withNote(job.call.news().trimEnd(), now, "\n\n");
}

/** Ends the shell with this handle by force, with everything that was started in it, and closes its connection. Those that have given it commands hear of that. */
export async function killShell(handle) {
  const shell = shellWith(handle);
  const isCertain = await end(shell, true);
  here().shells.delete(handle);
  return withNote(shell.job ? "" : shell.idle.take(true).trimEnd(), said(isCertain ? "shellKilled" : "shellHungUp", { SHELL: handle }), "\n\n");
}

/** Ends the shells of this conversation, and the commands that run in them: all, or those on the computer with this key. Says how many. */
export async function closeShells(chat, key) {
  const closed = [...chat.shells].filter(([, shell]) => key === undefined || !shell || shell.conn.key === key);
  for (const [handle] of closed) chat.shells.delete(handle);
  await Promise.all(closed.map(([, shell]) => shell && end(shell, Boolean(shell.job))));
  return closed.length;
}

/** Ends those on computers the user no longer has a case for, if that is what it takes. */
export async function closeRefused(chat) {
  for (const [handle, shell] of chat.shells) {
    if (!shell || !isRefused(identityOf({ client: shell.client, parsed: shell.conn.parsed }))) continue;
    chat.shells.delete(handle);
    await end(shell, Boolean(shell.job));
  }
}

/** Whether any shell on the computer with this key has been used in the last so many milliseconds, or is at a command. */
export const isUsed = (chat, key, milliseconds) => [...chat.shells.values()].some((shell) => shell && shell.conn.key === key && (shell.job || Date.now() - shell.lastUsedAt < milliseconds));
