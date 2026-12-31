// What this and ssh-bridge tell each other: see offline/bridge/bridge.c, or "The protocol of
// ssh-bridge" in the help. A message is a line with a number, a word and the length of each of its parts, and
// then the parts as they are, each with a 0 after it.
import { within } from "./remote.js";
import { limits } from "./settings.js";

const PROTOCOL = "ssh-bridge 1";
/** Whatever else the start of a shell on the other computer has printed may be before it. */
const HELLO = /0 hello(?: \d+)+\n/;
const MESSAGE = /^(\d+) (\w+)((?: \d+)*)\n/;

const message = (number, word, parts) => {
  const all = parts.map((part) => Buffer.from(String(part)));
  const end = Buffer.alloc(1);
  return Buffer.concat([Buffer.from(`${[number, word, ...all.map(({ length }) => length)].join(" ")}\n`), ...[].concat(...all.map((part) => [part, end]))]);
};

/** The end of a channel with an ssh-bridge at the other one. */
export class Talk {
  constructor(channel) {
    this.channel = channel;
    this.held = Buffer.alloc(0);
    this.asked = new Map();
    this.last = 0;
    channel.onData = (data) => {
      this.held = Buffer.concat([this.held, data]);
      this.read();
    };
    this.isThere = new Promise((resolve) => (this.greeted = resolve));
    channel.closed.then(() => {
      this.greeted();
      for (const { reject } of this.asked.values()) reject(channel.error || new Error(`ssh-bridge has ended. ${channel.noise}`.trim()));
      this.asked.clear();
    });
  }

  read() {
    if (!this.id) {
      const at = this.held.toString("latin1").search(HELLO);
      if (at < 0) return;
      this.held = this.held.slice(at);
    }
    for (;;) {
      const [line, number, word, lengths] = MESSAGE.exec(this.held.slice(0, 1024).toString("latin1")) || [];
      if (!line) return;
      let at = line.length;
      const parts = lengths.split(" ").slice(1).map((length) => this.held.slice(at, (at += Number(length) + 1)).slice(0, Number(length)).toString());
      if (this.held.length < at) return;
      this.held = this.held.slice(at);
      if (word === "hello" && !this.id) {
        [this.protocol, this.id] = parts;
        this.greeted(true);
        continue;
      }
      const { resolve, reject } = this.asked.get(number) || {};
      if (!resolve) continue;
      this.asked.delete(number);
      // From here on, there are no messages, but what the shell prints.
      if (word === "ok" && this.starts === number) this.channel.onData = () => {};
      if (word === "ok") resolve(parts[0]);
      else reject(Object.assign(new Error(parts[1] || parts[0]), { what: parts[0] }));
      if (word === "ok" && this.starts === number) return;
    }
  }

  /** Whether there is one, and it speaks as this does. */
  async hello() {
    if (!(await within(limits.whileConnecting(30) * 1000, this.isThere)) || !this.id) return false;
    if (this.protocol !== PROTOCOL) throw new Error(`it speaks ${JSON.stringify(this.protocol)}, and not ${JSON.stringify(PROTOCOL)}`);
    return true;
  }

  /** Gives what it answers. If it says why it cannot, that is the error, with `what` it is: unknown, missing or failed. */
  ask(word, ...parts) {
    return new Promise((resolve, reject) => {
      if (this.channel.isClosed) return reject(this.channel.error || new Error("ssh-bridge has ended."));
      const number = String(++this.last);
      if (word === "start") this.starts = number;
      this.asked.set(number, { resolve, reject });
      return this.channel.send(message(number, word, parts));
    });
  }
}
