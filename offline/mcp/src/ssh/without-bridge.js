// The shell on a computer that cannot run ssh-bridge. An SSH server only passes Ctrl+C on
// where there is a terminal, but what goes through a terminal is not what the shell has
// printed: it is broken into lines of the terminal, and there are signs in it that tell how to
// draw a screen. The user chooses between two ways to live with that.
import { typed } from "./break-event.js";
import { chatFolder } from "./chat-folder.js";
import { expand } from "./macros.js";
import { Channel, missing, Remote } from "./remote.js";
import { said } from "./said.js";
import { limits } from "./settings.js";
import { PIPE, randomNumber } from "./terminal.js";

/** Wide, as long lines are broken there. */
const PTY = { term: "dumb", cols: 1000, rows: 50 };
/** What a command for the SSH server can have in it. The program is in quotes if there is a space in it. */
const parts = ({ program, parameters, folder }) => ({
  PROGRAM: /\s/.test(program) ? `"${program}"` : program,
  PARAMETERS: parameters.replace(/\s*\r?\n\s*/g, " "),
  CHATDIR: folder,
});

const needsOther = () => new Error(said("needsOther"));

/** What both have in common: a terminal the shell is at, in `this.keys`, and files that go another way. */
class WithTerminal extends Remote {
  /** The files for commands are in the folder of the conversation. */
  async open() {
    this.files = await chatFolder(this.conn);
    this.sending = Promise.resolve();
    return this;
  }

  /** There is no program that could be asked, but the form may have a command for that. */
  async environment(names) {
    const { environmentStart } = this.conn.janForm;
    const values = {};
    if (!environmentStart.trim()) return values;
    for (const name of names) {
      const { stdout } = await this.conn.client.run(expand(environmentStart, { NAME: name }), { controlPriority: true, timeoutSeconds: limits.whileConnecting(15) });
      values[name] = stdout.toString().trim();
    }
    return values;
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

  sftp(work) {
    return this.conn.client.withSftp((sftp) => new Promise((resolve, reject) => work(sftp, (error) => (error ? reject(error) : resolve()))));
  }
  pathOf(name) {
    const { platform: paths } = this.conn.environment;
    return paths.toSftp(paths.join(this.files, name));
  }

  /** `flags` are those of a file that is there, or not. */
  file(name, text, flags = "w") {
    return this.sftp((sftp, done) => sftp.writeFile(this.pathOf(name), text, { flag: flags }, done));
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
      for (const { name } of files) await this.sftp((sftp, done) => sftp.unlink(this.pathOf(name), done)).catch(() => {});
    });
  }

  /** Writes to a file that a program there is reading. */
  answer({ name, text }) {
    return this.file(name, text, "r+");
  }

  /** With the key, as somebody at the terminal would. */
  async interrupt(answer) {
    if (answer) await this.answer(answer).catch(() => {});
    this.keys.send(typed(this.breaking));
  }

  endInput() {
    this.after(() => this.input.send());
  }
  leave() {
    this.endInput();
  }

  /** Takes the terminal away from the shell, as if somebody had hung up. That is all there is to be done from here, and a program may ignore it. */
  async kill() {
    this.keys.send(typed(this.breaking));
    this.keys.abort();
    this.channel.abort();
    return false;
  }
}

/** All through one terminal. It works wherever there is one, but the output has in it whatever a terminal needs. */
export class OneTerminal extends WithTerminal {
  async start(shell) {
    if (!shell.program) throw missing();
    this.breaking = shell.breaking;
    const { terminalStart } = this.conn.janForm;
    if (shell.parameters.includes(PIPE) || !terminalStart.trim()) throw needsOther();
    // Nobody says that it has started.
    this.keys = this.input = this.use(new Channel(this.conn, expand(terminalStart, { ...parts(shell), RNG: randomNumber() }), { isShell: true, pty: PTY }));
  }

  /** With the key that ends a line at every terminal. */
  write({ lines, files }) {
    super.write({ files, lines: lines.replace(/\r?\n/g, "\r") });
  }

  /** A terminal has no end of its input. When it is gone, so is the shell. */
  endInput() {
    this.after(() => this.channel.abort());
  }
}

/** The shell is at a terminal, for Ctrl+C, but its input and output go through another channel. */
export class TwoChannels extends WithTerminal {
  async start(shell) {
    if (!shell.program) throw missing();
    this.breaking = shell.breaking;
    const { relayStart, channelStart } = this.conn.janForm;
    if (!relayStart.trim() || !channelStart.trim()) throw needsOther();
    // The first makes the way for it, and the second starts the shell there.
    const own = { ...parts({ ...shell, parameters: shell.parameters.split(PIPE).join("3") }), RNG: randomNumber() };
    this.input = this.use(new Channel(this.conn, expand(relayStart, own)));
    await this.channel.heard("ready");
    this.keys = new Channel(this.conn, expand(channelStart, own), { isShell: true, pty: PTY });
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
    if (this.keys.code === 127) throw missing(shell.program);
    throw new Error(`The shell does not start on that computer: ${[this.screen, this.channel.noise, this.keys.noise].join(" ").replace(/\s+/g, " ").trim() || `exit code ${this.keys.code}`}`);
  }

  async close() {
    await super.close();
    if (this.keys) this.keys.abort();
  }
}
