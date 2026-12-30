// Starts a shell on the other computer that stays, and keeps hold of it: what it reads,
// what it prints, and Ctrl+C. The channel of the SSH connection it is started through has
// its output, stderr and all, and says on its own stderr how the shell is, in lines that
// begin with a random number. See unix-shell.js and windows-shell.js for the rest.
import { randomBytes } from "crypto";
import { StringDecoder } from "string_decoder";
import { limits } from "./settings.js";

/** How long a shell has for ending by itself when it is no longer needed. */
export const LEAVE = 3000;

/**
 * Runs `command` on the other computer until it ends. `onData` gets what it prints, `onLine`
 * what the lines with `token` on its stderr say, as `[word, rest]`.
 */
export class Channel {
  constructor(conn, command, token, onLine) {
    this.onData = () => {};
    this.onEnd = () => {};
    /** Whether the shell has ended, and with what exit code. The channel may be open for longer. */
    this.hasEnded = false;
    this.code = undefined;
    this.isClosed = false;
    this.error = undefined;
    /** What else there was on stderr. */
    this.noise = "";
    this.stopping = new AbortController();
    const decoder = new StringDecoder("utf8");
    let line = "";
    this.input = new Promise((resolve) => {
      this.closed = conn.client
        .run(command, {
          captureOutput: false,
          signal: this.stopping.signal,
          attach: resolve,
          onStdout: (data) => this.onData(data),
          onStderr: (data) => {
            const lines = (line + decoder.write(data)).split("\n");
            line = lines.pop();
            for (const text of lines) {
              const [first, word, ...rest] = text.replace(/\r$/, "").split(" ");
              if (first === token) onLine(word, rest.join(" "));
              else this.noise = `${this.noise}${text}\n`.slice(-4096);
            }
          },
        })
        .catch((error) => {
          if (!this.stopping.signal.aborted) this.error = error;
        })
        .then(() => {
          this.noise += line;
          this.isClosed = true;
          this.end();
        });
    });
    this.sending = this.input;
  }

  /** The shell has ended. */
  end(code) {
    if (code !== undefined) this.code = code;
    this.hasEnded = true;
    this.onEnd();
  }

  /** Does `work` with the input after everything before it. */
  send(work) {
    this.sending = this.sending.then(work).catch((error) => {
      if (this.hasEnded) return;
      this.error = error;
      this.abort();
    });
    return this.sending;
  }

  abort() {
    this.stopping.abort();
    this.end();
  }
}

/** Waits for `promise`, but no longer than so many milliseconds. Says whether it has come. */
export const within = (milliseconds, promise) => {
  let timer;
  return Promise.race([promise.then(() => true), new Promise((resolve) => (timer = setTimeout(resolve, milliseconds, false)))]).finally(() => clearTimeout(timer));
};

/** The common part of the shells on Windows and elsewhere. */
export class Remote {
  constructor(conn) {
    this.conn = conn;
    this.token = randomBytes(12).toString("hex");
    this.waiting = new Map();
  }

  open(command) {
    this.channel = new Channel(this.conn, command, this.token, (word, rest) => {
      if (word === "exit") this.channel.end(/^-?\d+$/.test(rest) ? Number(rest) : undefined);
      else if (this.waiting.has(word)) this.waiting.get(word)(rest);
    });
    this.channel.closed.then(() => {
      for (const resolve of this.waiting.values()) resolve(undefined);
    });
  }

  /** What comes after this word, or an error if it does not come. */
  async heard(word) {
    let said;
    const seconds = limits.whileConnecting(30);
    const isThere = await within(seconds * 1000, new Promise((resolve) => this.waiting.set(word, resolve)).then((text) => (said = text)));
    this.waiting.delete(word);
    if (said !== undefined) return said;
    const { error, noise } = this.channel;
    this.kill();
    if (error) throw error;
    throw new Error(`The shell could not be started on that computer${isThere ? "" : ` within ${seconds} seconds`}${noise.trim() ? `: ${noise.trim()}` : "."}`);
  }

  get hasEnded() {
    return this.channel.hasEnded;
  }
  get isClosed() {
    return this.channel.isClosed;
  }
  get code() {
    return this.channel.code;
  }
  get error() {
    return this.channel.error;
  }
  set onData(use) {
    this.channel.onData = use;
  }
  set onEnd(use) {
    this.channel.onEnd = use;
  }

  /** The shell is no longer needed: it ends as soon as it has read everything. */
  close() {
    const { channel } = this;
    if (channel.isClosed) return channel.closed;
    this.leave();
    channel.hasEnded = true;
    return within(LEAVE, channel.closed).then((isClosed) => isClosed || channel.abort());
  }
}
