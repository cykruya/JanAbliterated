// The shell on a computer that cannot run ssh-bridge. An SSH server only passes Ctrl+C on
// where there is a terminal, but what goes through a terminal is not what the shell has
// printed: it is broken into lines of the terminal, and there are signs in it that tell how to
// draw a screen. The user chooses between two ways to live with that.
import { randomBytes } from "crypto";
import { shellQuote } from "ssh-remote-mcp/dist/config/target.js";
import { Channel, missing, Remote } from "./remote.js";
import { chatFolder } from "./chat-folder.js";
import { said } from "./said.js";
import { limits } from "./settings.js";
import { PIPE } from "./terminal.js";

/** Wide, as long lines are broken there. */
const PTY = { term: "dumb", cols: 1000, rows: 50 };
const isWindows = (conn) => conn.environment.platform === "windows";
const oneLine = (parameters) => parameters.replace(/\s*\r?\n\s*/g, " ");

const needsBridge = () => new Error(said("needsBridge"));

/** What both have in common: a terminal the shell is at, in `this.keys`, and files that go another way. */
class WithTerminal extends Remote {
  /** The files for commands are in the folder of the conversation. */
  async open() {
    this.files = await chatFolder(this.conn);
    this.sending = Promise.resolve();
    return this;
  }

  aside(script, options) {
    return this.conn.client.run(`exec sh -c ${shellQuote(script)}`, { captureOutput: false, controlPriority: true, timeoutSeconds: limits.whileConnecting(15), ...options });
  }

  async environment(names) {
    // There is no program that could be asked, but SFTP has said where these are.
    if (isWindows(this.conn)) return { USERPROFILE: this.conn.environment.home, APPDATA: this.conn.adapter.dataFolder };
    const simple = names.filter((name) => /^[a-z_]\w*$/i.test(name));
    const { stdout } = await this.aside(simple.map((name) => `printf '%s\\n' "$(printf %s "$${name}" | tr '\\n' ' ')"`).join("\n") || ":", { captureOutput: true });
    const values = stdout.toString().split("\n");
    return Object.fromEntries(simple.map((name, n) => [name, values[n]]));
  }

  ascii(folder) {
    return folder;
  }

  /** One after the other, as the shell looks for a file as soon as it has read of it. */
  after(work) {
    this.sending = this.sending.then(work).catch((error) => {
      if (this.hasEnded) return;
      this.channel.error = error;
      this.channel.abort();
    });
  }

  /** `flags` are those of a file that is there, or not. */
  file(name, text, flags = "w") {
    const path = `${this.files}${isWindows(this.conn) ? "\\" : "/"}${name}`;
    if (!isWindows(this.conn)) return this.aside(`cat > ${shellQuote(path)}`, { input: text });
    return this.conn.client.withSftp((sftp) => new Promise((resolve, reject) => sftp.writeFile(`/${path.replace(/\\/g, "/")}`, text, { flag: flags }, (error) => (error ? reject(error) : resolve()))));
  }

  write({ lines, files }) {
    this.after(async () => {
      for (const { name, text } of files) await this.file(name, text);
      this.input.send(lines);
    });
  }

  remove(files) {
    this.after(async () => {
      if (files.length === 0 || this.hasEnded) return;
      if (!isWindows(this.conn)) return this.aside(`rm -f ${files.map(({ name }) => shellQuote(`${this.files}/${name}`)).join(" ")}`).catch(() => {});
      return this.conn.client.withSftp((sftp) => Promise.all(files.map(({ name }) => new Promise((resolve) => sftp.unlink(`/${this.files}\\${name}`.replace(/\\/g, "/"), resolve))))).catch(() => {});
    });
  }

  /** Writes to a file that a program there is reading. */
  answer({ name, text }) {
    return this.file(name, text, "r+");
  }

  /** With the key, as somebody at the terminal would. */
  async interrupt(answer) {
    if (answer) await this.answer(answer).catch(() => {});
    this.keys.send("\x03");
  }

  endInput() {
    this.after(() => this.input.send());
  }
  leave() {
    this.endInput();
  }

  /** Ends the shell now. What it has started goes with the terminal. */
  async kill() {
    this.keys.send("\x03");
    this.keys.abort();
    this.channel.abort();
  }
}

/** All through one terminal. It works wherever there is one, but the output has in it whatever a terminal needs. */
export class OneTerminal extends WithTerminal {
  async start({ program, parameters, folder }) {
    if (!program) throw missing();
    if (parameters.includes(PIPE)) throw needsBridge();
    let command = `${/\s/.test(program) ? `"${program}"` : program} ${oneLine(parameters)}`;
    if (!isWindows(this.conn)) {
      // Then it is as good as without a terminal: the shell itself is not at it, so it does not prompt.
      const script = `cd ${shellQuote(folder)}
stty -echo -onlcr -icanon min 1 time 0 2>/dev/null
# Nobody is to read here how that ends.
exec 2>/dev/null
trap : INT
{ trap "" INT; exec sh -c 'echo $$; exec cat'; } | {
  trap : INT
  read cat
  ${shellQuote(program)} ${oneLine(parameters)} 2>&1
  code=$?
  kill $cat
  exit $code
}`;
      command = `exec sh -c ${shellQuote(script)}`;
    }
    this.keys = this.input = this.use(new Channel(this.conn, command, { isShell: true, pty: PTY }));
    // Nobody says that it has started.
  }

  /** The key that ends a line at the terminal of Windows. */
  write({ lines, files }) {
    super.write({ files, lines: isWindows(this.conn) ? lines.replace(/\r?\n/g, "\r") : lines });
  }

  /** A terminal has no end of its input. When it is gone, so is the shell. */
  endInput() {
    this.after(() => this.channel.abort());
  }
}

/** The shell is at a terminal, for Ctrl+C, but its input and output go through pipes, and another channel. */
export class TwoChannels extends WithTerminal {
  async start({ program, parameters, folder }) {
    // It takes a program there that knows what a channel is.
    if (isWindows(this.conn)) throw needsBridge();
    if (!program) throw missing();
    const name = `jan-${randomBytes(12).toString("hex")}`;
    this.input = this.use(new Channel(this.conn, relay(name)));
    await this.channel.heard("ready");
    this.keys = new Channel(this.conn, start(name, program, oneLine(parameters), folder), { isShell: true, pty: PTY });
    // What is wrong would be there.
    this.screen = "";
    this.keys.onData = (data) => (this.screen = `${this.screen}${data}`.slice(-1000));
    // The end of the terminal is that of the shell. There may be some more output then.
    const says = this.keys.closed.then(() => {
      if (!this.channel.hasEnded) this.channel.end(this.keys.code);
      this.channel.send();
    });
    const isThere = await Promise.race([this.channel.next("connected"), says]);
    if (isThere) return;
    this.channel.abort();
    if (this.keys.error) throw this.keys.error;
    if (this.keys.code === 127) throw missing(program);
    throw new Error(`The shell does not start on that computer: ${[this.screen, this.channel.noise, this.keys.noise].join(" ").replace(/\s+/g, " ").trim() || `exit code ${this.keys.code}`}`);
  }

  async close() {
    await super.close();
    if (this.keys) this.keys.abort();
  }
}

// ------------------------------------------------------ the two channels --

const relay = (name) =>
  `exec sh -c ${shellQuote(`d="\${TMPDIR:-/tmp}/${name}"
umask 077
mkdir "$d" && mkfifo "$d/in" "$d/out" || exit 1
printf '\\001ready\\n' >&2
{ cat "$d/out"; } &
# When both are there, the shell has started.
exec 3> "$d/in"
printf '\\001connected\\n' >&2
cat >&3
exec 3>&-
wait
rm -rf "$d"`)}`;

const start = (name, program, line, folder) => {
  const from = line.includes(PIPE) ? '3< "$d/in" < /dev/null' : '< "$d/in"';
  return `exec sh -c ${shellQuote(`d="\${TMPDIR:-/tmp}/${name}"
command -v ${shellQuote(program)} > /dev/null || exit 127
cd ${shellQuote(folder)}
# The terminal is there for as long as somebody has it open.
exec ${shellQuote(program)} ${line.split(PIPE).join("3")} 9<&0 ${from} > "$d/out" 2>&1`)}`;
};
