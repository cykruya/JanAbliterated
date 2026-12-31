// A shell on the other computer that stays, and what it takes to keep hold of it: what it
// reads, what it prints, Ctrl+C, and its end. As a rule, a small program that this puts there
// does that, see bridge.js. For a computer that cannot run it, the user can choose one of two
// other ways, see without-bridge.js.
import { StringDecoder } from "string_decoder";
import { limits } from "./settings.js";

/** Waits for `promise`, but no longer than so many milliseconds. Says whether it has come. */
export const within = (milliseconds, promise) => {
  let timer;
  return Promise.race([promise.then(() => true), new Promise((resolve) => (timer = setTimeout(resolve, milliseconds, false)))]).finally(() => clearTimeout(timer));
};

/**
 * Runs `command` on the other computer until it ends. `onData` gets what it prints.
 * A line on its stderr that begins with the character 1 is for us, a word and the rest: see `heard`.
 * With `isShell`, its exit code is that of the shell.
 */
export class Channel {
  constructor(conn, command, { isShell, ...options } = {}) {
    this.onData = () => {};
    this.onEnd = () => {};
    /** Gives the exit code, if somebody knows it better than what the server has said. */
    this.exact = async (code) => code;
    /** Whether the shell has ended, and with what exit code. The channel may be open for longer. */
    this.hasEnded = false;
    this.code = undefined;
    this.isClosed = false;
    this.error = undefined;
    /** What else there was on stderr. */
    this.noise = "";
    /** What it has said and nobody has asked for yet, as `[word, rest]`, and who waits for more. */
    this.said = [];
    this.listening = new Set();
    this.stopping = new AbortController();
    const decoder = new StringDecoder("utf8");
    let line = "";
    const hear = (text) => {
      const [, word, rest] = /^\u0001(\S+) ?(.*)$/.exec(text) || [];
      if (word) this.said.push([word, rest]);
      else this.noise = `${this.noise}${text}\n`.slice(-4096);
      for (const look of this.listening) look();
    };
    this.input = new Promise((resolve) => {
      this.closed = conn.client
        .run(command, {
          captureOutput: false,
          ...options,
          signal: this.stopping.signal,
          attach: (to) => {
            // It may be open for longer than the shell runs. (The program ssh does not tell.)
            if (isShell && to.on) to.on("exit", (code) => typeof code === "number" && this.exited(code | 0));
            resolve(to);
          },
          onStdout: (data) => this.onData(data),
          onStderr: (data) => {
            const lines = (line + decoder.write(data)).split("\n");
            line = lines.pop();
            for (const text of lines) hear(text.replace(/\r$/, ""));
          },
        })
        .catch((error) => {
          if (!this.stopping.signal.aborted) this.error = error;
        })
        .then(async (result) => {
          this.noise += line;
          this.isClosed = true;
          await this.exited(isShell && result && typeof result.exitCode === "number" ? result.exitCode | 0 : undefined);
          // If that was known already, there is no more output to come from now on.
          this.onEnd();
          for (const look of this.listening) look();
        });
    });
    this.sending = this.input;
  }

  /** The shell has ended, which may be said in more than one way. */
  exited(code) {
    if (!this.exiting) this.exiting = this.exact(code).then((exact) => this.end(exact));
    return this.exiting;
  }
  end(code) {
    if (code !== undefined && !this.hasEnded) this.code = code;
    this.hasEnded = true;
    this.onEnd();
  }

  /** Sends this after everything before it, or ends the input. */
  send(bytes) {
    this.sending = this.sending.then((to) => {
      if (bytes === undefined) to.end();
      else if (!to.destroyed && !to.writableEnded) to.write(bytes);
      return to;
    });
    this.sending.catch(() => {});
  }

  /** What it says next, if that is one of these words: `[word, rest]`. Undefined if it closes without that. */
  async next(...words) {
    let look;
    const found = new Promise((resolve) => {
      look = () => {
        const at = this.said.findIndex(([word]) => words.includes(word));
        if (at < 0 && !this.isClosed) return;
        // The next one, which may come at the same time, is for somebody else.
        this.listening.delete(look);
        resolve(at < 0 ? undefined : this.said.splice(at, 1)[0]);
      };
      this.listening.add(look);
      look();
    });
    let said;
    await within(limits.whileConnecting(30) * 1000, found.then((is) => (said = is)));
    this.listening.delete(look);
    return said;
  }

  /** The same, or an error if it does not come. */
  async heard(...words) {
    const said = await this.next(...words);
    if (said) return said;
    if (this.error) throw this.error;
    const noise = this.noise.trim();
    const when = this.isClosed ? "" : ` within ${limits.whileConnecting(30)} seconds`;
    this.abort();
    throw new Error(`The shell could not be started on that computer${when}${noise ? `: ${noise}` : "."}`);
  }

  abort() {
    this.stopping.abort();
    this.end();
  }
}

/** What session.js knows of all of them. `this.channel` has the output of the shell, and knows of its end. */
export class Remote {
  constructor(conn) {
    this.conn = conn;
    /** What to do with the output, and at the end. */
    this.onData = () => {};
    this.onEnd = () => {};
  }
  /** To be called before a command: `this.files`, the folder for its files, may be another one by now. */
  async renew() {}
  /** There may be none before the shell is started. */
  use(channel) {
    this.channel = channel;
    channel.onData = (data) => this.onData(data);
    channel.onEnd = () => this.onEnd();
    return channel;
  }
  get hasEnded() {
    return Boolean(this.channel && this.channel.hasEnded);
  }
  get isClosed() {
    return Boolean(this.channel && this.channel.isClosed);
  }
  get code() {
    return this.channel && this.channel.code;
  }
  get error() {
    return this.channel && this.channel.error;
  }

  /** Does this after everything before it, as the shell looks for a file as soon as it has read of it. */
  after(work) {
    this.sending = (this.sending || Promise.resolve()).then(work).catch((error) => {
      if (this.hasEnded) return;
      this.channel.error = error;
      this.channel.abort();
    });
  }

  /** The shell is no longer needed: it ends as soon as it has read everything. Says whether the other side has closed the channel itself. If not, that is done here, unless it `stays` open. */
  async close(stays) {
    const { channel } = this;
    if (!channel || channel.isClosed) return true;
    this.leave();
    channel.hasEnded = true;
    const isClosed = await within(limits.leaveMilliseconds, channel.closed);
    if (!isClosed && !stays) channel.abort();
    return isClosed;
  }
}

/** What to say if there is no such program. */
export const missing = (program) => new Error(program ? `The shell the user has set for SSH, ${program}, is not on that computer.` : "No shell is set under Settings > MCP Servers > ssh.");
