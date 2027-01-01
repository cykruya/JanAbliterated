// What this and ssh-bridge tell each other: calls of functions of Windows, on every system, with what
// each pointer leads to in its place. See offline/bridge/protocol.h, or "The Protocol of ssh-bridge" in the help.
import { within } from "./remote.js";
import { limits } from "./settings.js";

/** The CRC-32 of the name of each method in UTF-16, its two halves put together. */
const METHODS = {
  Hello: 0x6b40,
  CreateProcessW: 0xe3f2,
  OpenProcess: 0x4ba7,
  WaitForSingleObject: 0x75c0,
  GetExitCodeProcess: 0x34e2,
  RegisterWaitForSingleObject: 0x6325,
  WaitForSingleObjectCallback: 0x5f69,
  UnregisterWait: 0x4f80,
  CreateJobObjectW: 0xdf9c,
  SetInformationJobObject: 0xfc61,
  AssignProcessToJobObject: 0xa663,
  TerminateJobObject: 0xe907,
  AttachConsole: 0x357a,
  FreeConsole: 0xba84,
  GenerateConsoleCtrlEvent: 0xd33a,
  WriteConsoleInputW: 0x125d,
  GetStdHandle: 0x92e5,
  SetHandleInformation: 0xff8e,
  CreateFileW: 0x1ccd,
  WriteFile: 0xe9fb,
  CloseHandle: 0x81a7,
  DeleteFileW: 0x3338,
  GetTempPathW: 0x98e4,
  CreateDirectoryW: 0xbbae,
  GetShortPathNameW: 0xc8d9,
  GetEnvironmentVariableW: 0xaa60,
};
const MAGIC = 0x42485353; // SSHB
const VERSION = 1;

/** Of the errors of Windows, those that are likely. */
const ERRORS = {
  2: "There is no such file.",
  3: "There is no such folder.",
  5: "Access is denied.",
  6: "It is no longer there.",
  87: "There is no such process, or something is wrong with what it was asked.",
  112: "There is no space left on the disk.",
  120: "This ssh-bridge cannot do that.",
  193: "This is no program for that computer.",
  216: "This is no program for that version of Windows.",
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

/** STARTUPINFOW: no window, and these standard handles. */
const startup = (input, output) => {
  const how = 0x101; // STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW
  return Buffer.concat([u32(68), flat(null), flat(null), flat(null), ...[0, 0, 0, 0, 0, 0, 0, how].map(u32), u16(0), u16(0), flat(null), ...[input, output, output].map(u32)]);
};
/** What CreateProcessW takes to start a shell. It has a console of its own, and its environment is that of ssh-bridge. */
export const shellOf = ({ program, parameters, folder, input, output }) => [null, `"${program}" ${parameters}`, null, null, 1, 0x410, null, folder || null, startup(input, output)];

/** What CreateFileW takes. */
const [GENERIC_READ, GENERIC_WRITE] = [0x80000000, 0x40000000];
const [OPEN_EXISTING, OPEN_ALWAYS] = [3, 4];
/** SECURITY_ATTRIBUTES of a handle that others get as well. */
const INHERITED = Buffer.concat([u32(12), flat(null), u32(1)]);
/** A file that goes with ssh-bridge. A program may be reading it. */
export const temporary = (name) => [name, GENERIC_WRITE, 7, null, OPEN_ALWAYS, 0x100, 0];
export const NOTHING = ["NUL", GENERIC_READ, 3, INHERITED, OPEN_EXISTING, 0, 0];
export const KEYBOARD = ["CONIN$", GENERIC_READ + GENERIC_WRITE, 3, null, OPEN_EXISTING, 0, 0];

/** What OpenProcess takes: SYNCHRONIZE, PROCESS_QUERY_INFORMATION, PROCESS_SET_QUOTA and PROCESS_TERMINATE. */
export const processOf = (id) => [0x100501, 0, id];
/** What RegisterWaitForSingleObject takes after the handle. `callback` comes back once the wait is over. */
export const waitWith = (callback) => {
  const [INFINITE, WT_EXECUTEONLYONCE] = [-1, 8];
  return [callback, 0, INFINITE, WT_EXECUTEONLYONCE];
};
/** What SetInformationJobObject takes after the job: a JOBOBJECT_EXTENDED_LIMIT_INFORMATION that says whether all in there is to end with ssh-bridge. */
export const limitsOf = (endsWithIt) => {
  const all = Buffer.alloc(112);
  all.writeUInt32LE(endsWithIt ? 0x2000 : 0, 16);
  return [9, all, all.length];
};

/** INPUT_RECORD[] of keys as in break-event.js. */
export const records = (keys) => Buffer.concat(keys.map(([isDown, count, key, scan, code, state]) => Buffer.concat([u16(1), u16(0), u32(isDown), ...[count, key, scan, code].map(u16), u32(state)])));

/** The end of a channel with an ssh-bridge at the other one. */
export class Talk {
  constructor(channel) {
    this.channel = channel;
    this.held = Buffer.alloc(0);
    /** Those that wait for an answer: it comes in the same order. */
    this.asked = [];
    /** What has been asked just now, and goes there together. */
    this.outgoing = [];
    /** What is to be called once a wait is over, by the number ssh-bridge knows it by. */
    this.callbacks = new Map();
    this.lastCallback = 0;
    /** What only one can do at a time, see `alone`. */
    this.turn = Promise.resolve();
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
        const known = all.slice(16, 16 + all.readUInt32LE(12));
        this.methods = new Set(Array.from({ length: known.length / 2 }, (_, n) => known.readUInt16LE(n * 2)));
        this.greeted(true);
        continue;
      }
      if (method === METHODS.WaitForSingleObjectCallback) {
        const number = all.readUInt32LE(0);
        const callback = this.callbacks.get(number);
        this.callbacks.delete(number);
        if (callback) callback();
        continue;
      }
      const one = this.asked.shift();
      if (!one || METHODS[one.method] !== method) {
        this.channel.error = new Error("ssh-bridge answers what nobody has asked.");
        this.channel.abort();
        if (one) one.reject(this.channel.error);
        return;
      }
      const [value, code] = [all.readUInt32LE(0), all.readUInt32LE(4)];
      if (code) {
        one.reject(Object.assign(new Error(ERRORS[code] || `Windows calls this error ${code}.`), { windowsError: code }));
        continue;
      }
      // From here on, there are no messages, but what the shell prints.
      const isOver = one.method === "CreateProcessW";
      if (isOver) this.channel.onData = () => {};
      one.resolve({ value, output: all.length >= 12 ? all.slice(12, 12 + all.readUInt32LE(8)) : Buffer.alloc(0) });
      if (isOver) return;
    }
  }

  /** Whether there is one, and it speaks as this does. */
  async hello() {
    if (!(await within(limits.whileConnecting(30) * 1000, this.isThere)) || !this.id) return false;
    if (this.version !== VERSION) throw new Error(`it speaks version ${this.version} of the protocol, and not ${VERSION}`);
    return true;
  }

  /** Not everyone knows all of them. */
  knows(method) {
    return this.methods.has(METHODS[method]);
  }

  /** The number for a function that is to be called once. */
  pointerTo(callback) {
    this.lastCallback++;
    this.callbacks.set(this.lastCallback, callback);
    return this.lastCallback;
  }

  /** Gives what the function returns, and what it has written to where its first pointer leads. What is asked at once is also done at once, with nothing in between. */
  ask(method, ...parts) {
    return new Promise((resolve, reject) => {
      if (this.channel.isClosed) return reject(this.channel.error || new Error("ssh-bridge has ended."));
      this.asked.push({ method, resolve, reject });
      if (this.outgoing.push(message(method, parts)) === 1) queueMicrotask(() => this.channel.send(Buffer.concat(this.outgoing.splice(0))));
      return undefined;
    });
  }
  /** The same, where that is a text. */
  async askText(method, ...parts) {
    const room = 32768;
    const { value, output } = await this.ask(method, ...parts, room);
    // Only Windows has no longer ones.
    const all = value < room ? output : (await this.ask(method, ...parts, value)).output;
    return all.toString("utf16le");
  }

  /** Does this when nobody else is at a console. ssh-bridge can only be at one. */
  alone(work) {
    const now = this.turn.then(work);
    this.turn = now.catch(() => {});
    return now;
  }
}
