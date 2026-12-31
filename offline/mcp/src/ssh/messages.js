// What this and ssh-bridge tell each other: calls of Windows, on every system, with what
// each pointer leads to in its place. See offline/bridge/protocol.h, or "The Protocol of ssh-bridge" in the help.
import { within } from "./remote.js";
import { limits } from "./settings.js";

/** The CRC-32 of the name of each method in UTF-16, its two halves put together. */
const METHODS = {
  Hello: 0x6b40,
  StartProcess: 0xfe02,
  ProcessExited: 0x9cf5,
  GenerateConsoleCtrlEvent: 0xd33a,
  WriteConsoleInput: 0xd92d,
  TerminateProcess: 0x78dd,
  WatchProcess: 0x6189,
  GetTempFolder: 0x252c,
  SaveFile: 0xb92f,
  DeleteFile: 0xa97d,
  GetEnvironmentVariable: 0x584c,
  GetShortPathName: 0x6d60,
};
const MAGIC = 0x42485353; // SSHB
const VERSION = 1;

/** Of the errors of Windows, those that are likely. */
const ERRORS = {
  2: "There is no such file.",
  3: "There is no such folder.",
  5: "Access is denied.",
  87: "There is no such process, or something is wrong with what it was asked.",
  112: "There is no space left on the disk.",
  120: "This ssh-bridge cannot do that.",
  193: "This is no program for that computer.",
  216: "This is no program for that version of Windows.",
  258: "It is still there.",
  267: "The folder cannot be used.",
  740: "It needs more rights than the account has.",
};
export const MISSING = [2, 3];

const u16 = (number) => {
  const all = Buffer.alloc(2);
  all.writeUInt16LE(number, 0);
  return all;
};
const u32 = (number) => {
  const all = Buffer.alloc(4);
  all.writeUInt32LE(number >>> 0, 0);
  return all;
};
/** What a pointer leads to, in its place: a text, some bytes, or nothing. */
const flat = (what) => {
  const data = what === null ? Buffer.alloc(0) : typeof what === "string" ? Buffer.from(what, "utf16le") : what;
  return Buffer.concat([u32(data.length), data]);
};

const message = (method, parts) => {
  const all = Buffer.concat(parts.map((part) => (typeof part === "number" ? u32(part) : flat(part))));
  return Buffer.concat([u16(METHODS[method]), u32(all.length), all]);
};

/** STARTUPINFOW: no window, and the standard handles of the connection itself. */
const startup = () => {
  const [input, output] = [-10, -11];
  const how = 0x101; // STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW
  return Buffer.concat([u32(68), flat(null), flat(null), flat(null), ...[0, 0, 0, 0, 0, 0, 0, how].map(u32), u16(0), u16(0), flat(null), ...[input, output, output].map(u32)]);
};
/** What CreateProcessW takes to start a shell. It has a console of its own, and its environment is that of ssh-bridge. */
export const shellOf = (program, parameters, folder) => [null, `"${program}" ${parameters}`, null, null, 1, 0x410, null, folder || null, startup()];

/** INPUT_RECORD[] of keys as in break-event.js. */
export const records = (keys) => Buffer.concat(keys.map(([isDown, count, key, scan, code, state]) => Buffer.concat([u16(1), u16(0), u32(isDown), ...[count, key, scan, code].map(u16), u32(state)])));

/** The exit code ssh-bridge says on stderr, if it has. */
export function exitCodeIn(noise) {
  const at = noise.indexOf(Buffer.concat([u16(METHODS.ProcessExited), u32(8)]));
  return at < 0 || noise.length < at + 14 ? undefined : noise.readInt32LE(at + 10);
}

/** The end of a channel with an ssh-bridge at the other one. */
export class Talk {
  constructor(channel) {
    this.channel = channel;
    this.held = Buffer.alloc(0);
    /** Those that wait for an answer: it comes in the same order. */
    this.asked = [];
    channel.onData = (data) => {
      this.held = Buffer.concat([this.held, data]);
      this.read();
    };
    this.isThere = new Promise((resolve) => (this.greeted = resolve));
    channel.closed.then(() => {
      this.greeted();
      for (const { reject } of this.asked.splice(0)) reject(channel.error || new Error(`ssh-bridge has ended. ${channel.noise}`.trim()));
    });
  }

  read() {
    if (!this.id) {
      // Whatever else the start of a shell on the other computer has printed may be before it.
      const magic = this.held.indexOf(u32(MAGIC));
      const at = magic - 6;
      if (at < 0 || this.held.readUInt16LE(at) !== METHODS.Hello) return;
      this.held = this.held.slice(at);
    }
    while (this.held.length >= 6) {
      const method = this.held.readUInt16LE(0);
      const all = this.held.slice(6, 6 + this.held.readUInt32LE(2));
      if (all.length < this.held.readUInt32LE(2)) return;
      this.held = this.held.slice(6 + all.length);
      if (!this.id) {
        [this.version, this.id] = [all.readUInt32LE(4), all.readUInt32LE(8)];
        this.greeted(true);
        continue;
      }
      if (method === METHODS.ProcessExited) continue;
      const one = this.asked.shift();
      if (!one || METHODS[one.method] !== method) {
        this.channel.error = new Error("ssh-bridge answers what nobody has asked.");
        this.channel.abort();
        if (one) one.reject(this.channel.error);
        return;
      }
      const code = all.readUInt32LE(4);
      if (!all.readUInt32LE(0)) {
        one.reject(Object.assign(new Error(ERRORS[code] || `Windows calls this error ${code}.`), { windowsError: code }));
        continue;
      }
      // From here on, there are no messages, but what the shell prints.
      if (one.method === "StartProcess") this.channel.onData = () => {};
      one.resolve(all.length > 8 ? all.slice(12, 12 + all.readUInt32LE(8)) : undefined);
      if (one.method === "StartProcess") return;
    }
  }

  /** Whether there is one, and it speaks as this does. */
  async hello() {
    if (!(await within(limits.whileConnecting(30) * 1000, this.isThere)) || !this.id) return false;
    if (this.version !== VERSION) throw new Error(`it speaks version ${this.version} of the protocol, and not ${VERSION}`);
    return true;
  }

  /** Gives what the method has written to its pointer, if there is one. */
  ask(method, ...parts) {
    return new Promise((resolve, reject) => {
      if (this.channel.isClosed) return reject(this.channel.error || new Error("ssh-bridge has ended."));
      this.asked.push({ method, resolve, reject });
      return this.channel.send(message(method, parts));
    });
  }
  /** The same, where that is a text. */
  async askText(method, ...parts) {
    return (await this.ask(method, ...parts)).toString("utf16le");
  }
}
