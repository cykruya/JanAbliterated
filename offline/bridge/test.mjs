// Talks to an ssh-bridge as JanAbliterated does, but without SSH.
//
//   node test.mjs <ssh-bridge> [<what runs it> ...]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const [bridge, ...runner] = process.argv.slice(2);
const windows = process.platform === "win32" || /wine/.test(runner.join(" "));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The number of a method: the two halves of the CRC-32 of its name, put together. */
const crcOf = (name) => {
  let crc = ~0;
  for (const byte of Buffer.from(name, "utf16le")) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (~crc & 0xffff) ^ (~crc >>> 16);
};
const u32 = (number) => {
  const all = Buffer.alloc(4);
  all.writeUInt32LE(number >>> 0);
  return all;
};
/** A pointer, laid flat: to a text, to some bytes, or to nothing. */
const flat = (what) => {
  const data = what === null ? Buffer.alloc(0) : typeof what === "string" ? Buffer.from(what, "utf16le") : what;
  return Buffer.concat([u32(data.length), data]);
};
/** Numbers, and whatever else a pointer leads to. */
const message = (method, ...parts) => {
  const all = Buffer.concat(parts.map((part) => (typeof part === "number" ? u32(part) : flat(part))));
  const head = Buffer.alloc(6);
  head.writeUInt16LE(crcOf(method));
  head.writeUInt32LE(all.length, 2);
  return Buffer.concat([head, all]);
};
/** What CreateProcessW takes, with these three handles. */
const process_ = ({ application = null, line, environment = null, folder = null, input, output, flags = 0x410 }) => {
  const word = Buffer.alloc(4); // wShowWindow = SW_HIDE, cbReserved2
  const startup = Buffer.concat([u32(68), flat(null), flat(null), flat(null), ...[0, 0, 0, 0, 0, 0, 0, 0x101].map(u32), word, flat(null), ...[input, output, output].map(u32)]);
  return ["CreateProcessW", application, line, null, null, 1, flags, environment, folder, startup];
};
/** A function to be called once a wait is over. ssh-bridge only gives this back. */
const CALLBACK = 0xfedcba98;
const [GENERIC_READ, GENERIC_WRITE, NO_HANDLE] = [0x80000000, 0x40000000, 0xffffffff];
const [OPEN_EXISTING, OPEN_ALWAYS] = [3, 4];
/** What CreateFileW takes. A temporary one goes with ssh-bridge. */
const file_ = (name, access, how, { share = 7, security = null, flags = 0 } = {}) => ["CreateFileW", name, access, share, security, how, flags, 0];
const TEMPORARY = { flags: 0x100 };
/** SECURITY_ATTRIBUTES of a handle that others get as well. */
const INHERITED = Buffer.concat([u32(12), flat(null), u32(1)]);
/** What SetInformationJobObject takes: whether all that is in there ends with ssh-bridge. */
const limit_ = (job, is) => {
  const all = Buffer.alloc(112);
  all.writeUInt32LE(is ? 0x2000 : 0, 16);
  return ["SetInformationJobObject", job, 9, all, all.length];
};
/** SYNCHRONIZE, PROCESS_QUERY_INFORMATION, PROCESS_SET_QUOTA and PROCESS_TERMINATE */
const RIGHTS = 0x100501;
/** What is behind a pointer to where nothing was written. */
const NULL = Buffer.alloc(0);
const KEY = { isDown: 1, count: 1, key: 0, scan: 0, code: 0, state: 0 };
/** An INPUT_RECORD each. */
const keys = (...all) =>
  Buffer.concat(
    all.map((given) => {
      const { isDown, count, key, scan, code, state } = { ...KEY, ...given };
      const record = Buffer.alloc(20);
      record.writeUInt16LE(1);
      record.writeUInt32LE(isDown, 4);
      [count, key, scan, code].forEach((number, at) => record.writeUInt16LE(number, 8 + at * 2));
      record.writeUInt32LE(state, 16);
      return record;
    }),
  );

const NAMES =
  "CreateProcessW OpenProcess TerminateProcess WaitForSingleObject CreateJobObjectW SetInformationJobObject AssignProcessToJobObject TerminateJobObject AttachConsole FreeConsole GenerateConsoleCtrlEvent GetStdHandle SetHandleInformation CreateFileW WriteFile CloseHandle DeleteFileW GetTempPathW CreateDirectoryW RemoveDirectoryW GetEnvironmentVariableW".split(
    " ",
  );
/** What others may do without. */
const MORE = "GetExitCodeProcess RegisterWaitForSingleObject UnregisterWait ResumeThread WriteConsoleInputW GetShortPathNameW".split(" ");
if (windows) NAMES.push(...MORE);

class Bridge {
  constructor(args = [], env = {}) {
    const [program, ...first] = [...runner, path.resolve(bridge)];
    this.process = spawn(program, [...first, ...args], { env: { ...process.env, JAN_TEST: "a b\nc \u4e2d\u{1f600}", ...env } });
    this.held = Buffer.alloc(0);
    this.noise = Buffer.alloc(0);
    /** Of the processes somebody waits for, those that have ended: what was given for them. */
    this.waited = [];
    this.process.stdin.on("error", () => {});
    this.process.stderr.on("data", (data) => (this.noise = Buffer.concat([this.noise, data])));
    this.hears(this.process.stdout);
    this.ended = new Promise((resolve) => this.process.on("close", (code) => ((this.isOver = true), resolve(code))));
  }
  hears(from) {
    from.on("data", (data) => (this.held = Buffer.concat([this.held, data])));
  }
  send(...what) {
    this.process.stdin.write(message(...what));
  }
  async until(what, milliseconds = 10_000) {
    for (const end = Date.now() + milliseconds; Date.now() < end; await sleep(5)) {
      const is = what();
      if (is) return is;
    }
    return assert.fail(JSON.stringify({ held: this.held.toString("latin1").slice(-300), noise: this.noise.toString("latin1") }));
  }
  /** The next message: its method, and a reader of what is in there. */
  async message() {
    const length = await this.until(() => this.held.length >= 6 && this.held.length >= 6 + this.held.readUInt32LE(2) && this.held.readUInt32LE(2) + 6);
    const all = this.held.subarray(0, length);
    this.held = this.held.subarray(length);
    let at = 6;
    const number = () => all.readUInt32LE((at += 4) - 4);
    const bytes = (count = number()) => all.subarray(at, (at += count));
    return { method: all.readUInt16LE(0), number, bytes, text: () => bytes().toString("utf16le"), isOver: () => at === length };
  }
  /** What comes of asking for that: `[Return, LastError, ...]`, with what is behind each pointer. */
  async ask(...what) {
    return (await this.askAll(what))[0];
  }
  /** The same, of all these at once. */
  async askAll(...all) {
    for (const what of all) this.send(...what);
    const answers = [];
    for (const [method] of all) {
      let it = await this.message();
      // That may be said at any time.
      for (; it.method === crcOf("WaitForSingleObjectCallback"); it = await this.message()) this.waited.push(this.waits(it));
      assert.equal(it.method, crcOf(method));
      const answer = [it.number(), it.number()];
      while (!it.isOver()) answer.push(it.bytes());
      answers.push(answer);
    }
    return answers;
  }
  waits(it) {
    assert.equal(it.number(), CALLBACK);
    const context = it.number();
    assert.deepEqual([...it.bytes(1)], [0]);
    assert.ok(it.isOver());
    return context;
  }
  /** What it returns, once it has worked, and what is behind the first pointer. */
  async does(...what) {
    const [is, error, value] = await this.ask(...what);
    assert.equal(error, 0, what[0]);
    return Object.assign(value || Buffer.alloc(0), { is });
  }
  async gives(...what) {
    return (await this.does(...what)).is;
  }
  async says(...what) {
    const text = await this.does(...what);
    assert.equal(text.is, text.length / 2);
    return text.toString("utf16le");
  }
  /** All of these work. */
  async doesAll(...all) {
    (await this.askAll(...all)).forEach(([, error], n) => assert.equal(error, 0, all[n][0]));
  }
  async hello() {
    const it = await this.message();
    assert.equal(it.method, crcOf("Hello"));
    assert.deepEqual([it.number(), it.number()], [0x42485353, 1]);
    this.id = it.number();
    const methods = it.bytes();
    assert.deepEqual(Array.from({ length: methods.length / 2 }, (_, n) => methods.readUInt16LE(n * 2)), NAMES.map(crcOf));
    this.token = it.text();
    return this;
  }
  /** This connection becomes that of a shell. */
  async start(line, more = {}) {
    const [input, output] = [await this.gives("GetStdHandle", -10), await this.gives("GetStdHandle", -11)];
    await this.doesAll(["SetHandleInformation", input, 1, 1], ["SetHandleInformation", output, 1, 1]);
    const it = await this.does(...process_({ line: typeof line === "string" ? line : line(input), folder: here, input, output, ...more }));
    assert.deepEqual([it.is, it.length], [1, 16]);
    this.shell = it.readUInt32LE(8);
    return this;
  }
  /** Has a job for that connection, before there is a shell. What comes of the end of it is told with the number of its process. */
  async holds({ id }) {
    const [process, job] = [await this.gives("OpenProcess", RIGHTS, 0, id), await this.gives("CreateJobObjectW", null, null)];
    await this.doesAll(limit_(job, true), ["AssignProcessToJobObject", job, process]);
    if (windows) await this.does("RegisterWaitForSingleObject", process, CALLBACK, id, -1, 8);
    return { process, job };
  }
  /** Presses Ctrl+C, or Ctrl+Break. */
  async presses({ shell }, event) {
    this.send("FreeConsole");
    this.send("AttachConsole", shell);
    this.send("GenerateConsoleCtrlEvent", event, 0);
    this.send("FreeConsole");
    const all = [];
    for (let n = 0; n < 4; n++) all.push((({ number }) => [number(), number()])(await this.message()));
    assert.deepEqual(all.slice(1), [[1, 0], [1, 0], [1, 0]]);
  }
  /** Writes a file, and gives what comes of it. */
  async saves(name, content) {
    const file = await this.gives(...file_(name, GENERIC_WRITE, OPEN_ALWAYS, TEMPORARY));
    const [[is, , count], closed] = await this.askAll(["WriteFile", file, content, content.length, null], ["CloseHandle", file]);
    assert.deepEqual([is, count.readUInt32LE(0), closed[0]], [1, content.length, 1]);
  }
  /** A folder of its own for that. */
  async folder() {
    const all = await this.says("GetTempPathW", 1000);
    const name = `${all}jan-test-${process.pid}-${++folders}`;
    await this.does("CreateDirectoryW", name, null);
    return [name, all.slice(-1)];
  }
  /** Once it is a shell. */
  type(text) {
    this.process.stdin.write(text);
  }
  async prints(what) {
    const out = () => this.held.toString().replace(/\r\n/g, "\n");
    await this.until(() => out().includes(what));
    const all = out();
    this.held = Buffer.alloc(0);
    return all;
  }
}

let failed = 0;
let folders = 0;
const running = new Set();
const begin = async (...args) => {
  const it = new Bridge(...args);
  running.add(it);
  return it.hello();
};
async function test(name, run) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const begun = Date.now();
  try {
    await run();
    console.log(`  ok    ${name} (${Date.now() - begun} ms)`);
  } catch (error) {
    failed++;
    console.log(`  FAIL  ${name}\n${String(error.stack).replace(/^/gm, "        ")}`);
  }
  for (const it of running) it.process.kill("SIGKILL");
  running.clear();
}
const here = windows ? "C:\\" : "/";
const [shell, end] = windows ? ["cmd /D /Q", "\r\n"] : ["sh", "\n"];
/** One that is a shell, and one that stays. */
const both = async () => {
  const it = await (await begin()).start(shell);
  return [it, await begin()];
};
/** A time to wait that nobody else has, by which a process can be found. */
const long = `77.${process.pid}`;
const isThere = (line) =>
  fs.readdirSync("/proc").some((id) => {
    try {
      return fs.readFileSync(`/proc/${id}/cmdline`, "latin1") === line;
    } catch (error) {
      return false;
    }
  });
const isAlive = (id) => {
  try {
    process.kill(id, 0);
    return true;
  } catch (error) {
    return false;
  }
};

await test("becomes a shell, and gives its exit code", async () => {
  const [it] = await both();
  if (!windows) assert.equal(it.shell, it.id);
  it.type(`echo one${end}`);
  assert.match(await it.prints("one\n"), /(^|\n|>)one\n/);
  it.type(`echo wrong 1>&2${end}`);
  await it.prints("wrong");
  it.type(`exit 7${end}`);
  assert.equal(await it.ended, 7);
  assert.equal(it.noise.length, 0);
});
await test("is asked for the environment, and for a path in ASCII", async () => {
  const it = await begin();
  const text = "a b\nc \u4e2d\u{1f600}";
  assert.equal(await it.says("GetEnvironmentVariableW", "JAN_TEST", 100), text);
  assert.equal(await it.says("GetEnvironmentVariableW", "JAN_TEST", text.length + 1), text);
  assert.deepEqual(await it.ask("GetEnvironmentVariableW", "JAN_TEST", text.length), [text.length + 1, 0, NULL]);
  assert.deepEqual(await it.ask("GetEnvironmentVariableW", "JAN_NOTHING", 100), [0, 203, NULL]);
  if (windows) assert.equal(await it.says("GetShortPathNameW", here, 100), here);
});
await test("says what is wrong, and goes on", async () => {
  const it = await begin();
  const [input, output] = [await it.gives("GetStdHandle", -10), await it.gives("GetStdHandle", -11)];
  const start = (what) => it.ask(...process_({ input, output, ...what }));
  // What a function would have written is nothing then, but it is there.
  assert.deepEqual(await start({ line: "no-such-shell x" }), [0, 2, NULL]);
  assert.deepEqual(await start({ line: shell, folder: windows ? "C:\\no such folder" : "/no such folder" }), [0, 267, NULL]);
  assert.deepEqual(await it.ask("CreateProcessW", "x"), [0, 87, NULL]);
  assert.deepEqual(await it.ask("Dance", "x", 7), [0, 120]);
  assert.deepEqual(await it.ask(...file_(`${here}no such folder/x`, GENERIC_WRITE, OPEN_ALWAYS)), [NO_HANDLE, windows ? 3 : 2]);
  assert.deepEqual(await it.ask(...file_(`${here}none`, GENERIC_READ, OPEN_EXISTING)), [NO_HANDLE, 2]);
  assert.deepEqual(await it.ask("OpenProcess", RIGHTS, 0, 4194300), [0, 87]);
  // It may have come with a console.
  await it.ask("FreeConsole");
  assert.deepEqual(await it.ask("AttachConsole", 4194300), [0, 87]);
  assert.deepEqual(await it.ask("AttachConsole"), [0, 87]);
  assert.deepEqual(await it.ask("SetHandleInformation", 0x7ffffff0, 1, 1), [0, 6]);
  assert.deepEqual(await it.ask("WriteFile", 0x7ffffff0, Buffer.from("x"), 1, null), [0, 6, NULL]);
  for (const what of [["CloseHandle", 0x7ffffff0], ["TerminateJobObject", 0x7ffffff0, 1], ["TerminateProcess", 0x7ffffff0, 1]]) assert.deepEqual(await it.ask(...what), [0, 6], what[0]);
  assert.deepEqual(await it.ask("WaitForSingleObject", 0x7ffffff0, 0), [NO_HANDLE, 6]);
  // There is no console to press a key at.
  assert.deepEqual(await it.ask("GenerateConsoleCtrlEvent", 0, 0), [0, 6]);
  if (!windows) for (const name of MORE) assert.deepEqual(await it.ask(name, 1, 2, 3), [0, 120]);
  await it.start(shell);
  it.type(`echo still here${end}`);
  await it.prints("still here");
});
await test("takes a program and an environment as Windows does", async () => {
  const program = windows ? `${process.env.SystemRoot}\\System32\\cmd.exe` : "/bin/sh";
  const environment = `${Object.entries({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || "", JAN_OWN: "\u4e2d e", JAN_LAST: "x" }).map(([name, value]) => `${name}=${value}\0`).join("")}\0`;
  const it = await (await begin()).start(windows ? '"called this" /D /Q' : '"called this"', { application: program, environment });
  it.type(windows ? `chcp 65001 >nul${end}echo [%JAN_OWN%] [%JAN_LAST%] [%JAN_TEST%]${end}` : 'echo "[$JAN_OWN] [$JAN_LAST] [$JAN_TEST]"\n');
  assert.match(await it.prints(windows ? "TEST%]\n" : "[]\n"), /\[\u4e2d e\] \[x\]/);
});
await test("does not start for an answer to what it is", async () => {
  const it = new Bridge(["version"]);
  assert.equal(await it.ended, 0);
  assert.equal(it.held.toString().trim(), "ssh-bridge 1");
});
await test("saves files, and takes them with it", async () => {
  const [it, other] = await both();
  const [folder, between] = await other.folder();
  assert.deepEqual(await other.ask("CreateDirectoryW", folder, null), [0, 183]);
  const text = Buffer.from("x y\n\u4e2d\0z".repeat(20_000));
  await other.saves(`${folder}${between}jan-1.txt`, text);
  if (!runner.length) assert.ok(fs.readFileSync(path.join(folder, "jan-1.txt")).equals(text));
  const second = `${folder}${between}jan-2.txt`;
  await other.saves(second, Buffer.from("read me"));
  it.type(`${windows ? "type" : "cat"} "${second}"${end}`);
  await it.prints("read me");
  assert.deepEqual(await other.ask("RemoveDirectoryW", folder), [0, windows ? 145 : 31]);
  await other.does("DeleteFileW", second);
  assert.deepEqual(await other.ask("DeleteFileW", second), [0, 2]);
  if (!runner.length) assert.deepEqual(fs.readdirSync(folder), ["jan-1.txt"]);
  // Another one is deleted by hand, and one is not temporary.
  const [gone] = await other.folder();
  await other.does("RemoveDirectoryW", gone);
  const [kept] = await other.folder();
  const file = await other.gives(...file_(`${kept}${between}kept.txt`, GENERIC_WRITE, OPEN_ALWAYS));
  await other.does("CloseHandle", file);
  other.process.stdin.end();
  assert.equal(await other.ended, 0);
  if (runner.length) return;
  assert.equal(fs.existsSync(folder), false);
  assert.deepEqual(fs.readdirSync(kept), ["kept.txt"]);
  fs.unlinkSync(path.join(kept, "kept.txt"));
  fs.rmdirSync(kept);
});
await test("presses Ctrl+C from another connection, and the shell stays", async () => {
  const [it, other] = await both();
  // As the presets do.
  it.type(windows ? `set x=5${end}` : "trap 'break 999 2>/dev/null' INT; x=5\n");
  for (const wait of windows ? ["ping -n 60 127.0.0.1", "ping -n 60 127.0.0.1"] : ["sleep 60", "while :; do :; done", "(sleep 60; echo no)"]) {
    it.type(`echo begun${end}${wait}${end}`);
    await it.prints("begun");
    await sleep(500);
    // Much that waits to be read does not get in the way.
    it.type(`echo x is ${windows ? "%x%" : "$x"}${end}${`echo ${"y".repeat(1000)}${end}`.repeat(30)}`);
    const begun = Date.now();
    await other.presses(it, 0);
    assert.doesNotMatch(await it.prints("x is 5"), /no/);
    assert.ok(Date.now() - begun < 3000);
    it.type(`echo later${end}`);
    await it.prints("later");
  }
});
await test("presses Ctrl+Break", async () => {
  const [it, other] = await both();
  it.type(windows ? `ping -n 4 127.0.0.1${end}` : "trap : QUIT; sh -c 'trap \"echo told; exit\" QUIT; echo TTL=; while :; do sleep 0.1; done'\n");
  await it.prints("TTL=");
  await other.presses(it, 1);
  await it.prints(windows ? "Control-Break" : "told");
  it.type(`echo later${end}`);
  await it.prints("later");
});
if (windows)
  await test("types keys", async () => {
    const [it, other] = await both();
    it.type(`powershell -NoProfile -Command "'on'; 1..2 | %{ $k = [Console]::ReadKey($true); 'told ' + $k.Modifiers + ' ' + $k.Key }" <CON${end}`);
    await it.prints("on\n");
    await other.ask("FreeConsole");
    await other.does("AttachConsole", it.shell);
    const keyboard = await other.gives(...file_("CONIN$", GENERIC_READ + GENERIC_WRITE, OPEN_EXISTING, { share: 3 }));
    assert.equal((await other.does("WriteConsoleInputW", keyboard, keys({ key: 0x46, scan: 0x21, code: 0x66, state: 2 }, { key: 0x58, code: 0x78 }), 2)).readUInt32LE(0), 2);
    await other.doesAll(["CloseHandle", keyboard], ["FreeConsole"]);
    assert.match(await it.prints(" X"), /told Alt F\n/);
    it.type(`echo later${end}`);
    await it.prints("later");
  });
/** What it is at, and in the background. */
const work = windows ? `start /b ping -n 78 127.0.0.1 >nul${end}ping -n 78 127.0.0.1${end}` : `sleep ${long} & sleep ${long}\n`;
const isWorking = () => !windows && isThere(`sleep\0${long}\0`);
/** Two that become shells, and one that stays and has a job for each. */
const held = async () => {
  const [other, it, third] = [await begin(), await begin(), await begin()];
  const jobs = [await other.holds(it), await other.holds(third)];
  await it.start(shell);
  await third.start(shell);
  return [other, it, third, ...jobs];
};
/** Whose end it was told of, as soon as it was. */
const waited = async (it) => {
  if (it.waited.length > 0) return it.waited.shift();
  const said = await it.message();
  assert.equal(said.method, crcOf("WaitForSingleObjectCallback"));
  return it.waits(said);
};
await test("ends a shell with all it has started", async () => {
  const [other, it, third, job] = await held();
  it.type(work);
  await sleep(700);
  assert.equal(isWorking(), !windows);
  assert.equal(await other.gives("WaitForSingleObject", job.process, 50), 258);
  const begun = Date.now();
  await other.does("TerminateJobObject", job.job, 9);
  assert.equal(await other.gives("WaitForSingleObject", job.process, 3000), 0);
  assert.ok(Date.now() - begun < 2000);
  await it.ended;
  assert.equal(isWorking(), false);
  if (windows) {
    assert.equal(await waited(other), it.id);
    assert.equal((await other.does("GetExitCodeProcess", job.process)).readUInt32LE(0), 9);
  }
  // It is gone already.
  await other.does("TerminateJobObject", job.job, 1);
  await other.doesAll(["CloseHandle", job.job], ["CloseHandle", job.process]);
  assert.deepEqual(await other.ask("CloseHandle", job.job), [0, 6]);
  third.type(`echo still here${end}`);
  await third.prints("still here");
});
await test("takes with it what is to go, and nothing else", async () => {
  const [other, it, third, , job] = await held();
  await other.does(...limit_(job.job, false));
  it.type(work);
  await sleep(700);
  other.process.stdin.end();
  assert.equal(await other.ended, 0);
  await it.ended;
  assert.equal(isWorking(), false);
  third.type(`echo still here${end}`);
  await third.prints("still here");
});
await test("ends when it is told to in no other way than that", async () => {
  if (windows) return;
  const it = await begin();
  const [folder] = await it.folder();
  it.process.kill("SIGHUP");
  it.process.kill("SIGTERM");
  await it.says("GetTempPathW", 1000);
  assert.ok(fs.existsSync(folder));
  it.process.stdin.end();
  assert.equal(await it.ended, 0);
  assert.equal(fs.existsSync(folder), false);
});
await test("the shell ends when there is nothing more to read", async () => {
  const [it] = await both();
  it.type(`echo last${end}`);
  it.process.stdin.end();
  await it.ended;
  assert.match(it.held.toString(), /last/);
});
await test("lets everything through as it is", async () => {
  if (windows) return;
  const bytes = Buffer.from(Array.from({ length: 3_000_000 }, (_, n) => (n * 7) % 256));
  const it = await (await begin()).start("cat");
  it.process.stdin.end(bytes);
  assert.equal(await it.ended, 0);
  assert.ok(it.held.equals(bytes));
});
await test("gives the input through a handle", async () => {
  const it = await begin();
  const nothing = await it.gives(...file_("NUL", GENERIC_READ, OPEN_EXISTING, { share: 3, security: INHERITED }));
  if (!windows) {
    // INHERITED is only for Windows: elsewhere, the standard handles are always there.
    await it.start((input) => `sh -c 'cat; cat <&${input}; echo "$0"; ls /proc/self/fd | tr "\\n" " "' "a b"`, { input: nothing });
    it.process.stdin.end("through\n");
    assert.equal(await it.ended, 0);
    assert.equal(it.held.toString(), "through\na b\n0 1 2 3 4 ");
    return;
  }
  const script = "$h = New-Object Microsoft.Win32.SafeHandles.SafeFileHandle([IntPtr]@, $false); $r = New-Object IO.StreamReader(New-Object IO.FileStream($h, 'Read')); 'got ' + $r.ReadLine() + [Console]::In.ReadLine() + '.'";
  await it.start((input) => `powershell -NoProfile -Command "${script.replace("@", input)}"`, { input: nothing });
  it.type("through\r\n");
  await it.prints("got through.");
});

/** A pipe with a name, and whoever comes to it. */
const pipe = (name) => {
  const server = net.createServer({ allowHalfOpen: true });
  const come = new Promise((resolve) => server.once("connection", (socket) => (server.close(), socket.on("error", () => {}), resolve(socket))));
  return new Promise((resolve) => server.listen(name, () => resolve({ come })));
};
// Jan itself does not run on what is older than that.
if (windows && !runner.length && !/before-xp/.test(bridge))
  await test("starts shells with pipes of their own, over a pair of pipes", async () => {
    const name = `\\\\.\\pipe\\jan-test-${process.pid}`;
    const [input, output] = await Promise.all([pipe(`${name}-in`), pipe(`${name}-out`)]);
    const it = new Bridge([name, "token"]);
    running.add(it);
    it.hears(await output.come);
    const to = await input.come;
    it.send = (...what) => to.write(message(...what));
    await it.hello();
    assert.equal(it.token, "token");
    const open = async (what, access) => it.gives(...file_(`${name}-${what}`, access, OPEN_EXISTING, { share: 0, flags: 0x110000 })); // SECURITY_IDENTIFICATION
    assert.deepEqual(await it.ask(...file_(`${name}-none`, GENERIC_READ, OPEN_EXISTING)), [NO_HANDLE, 2]);
    const start = async (n) => {
      const ends = await Promise.all([pipe(`${name}-${n}-in`), pipe(`${name}-${n}-out`)]);
      const [input, output] = [await open(`${n}-in`, GENERIC_READ + 0x100), await open(`${n}-out`, GENERIC_WRITE + 0x80)];
      const [stdin, stdout] = [await ends[0].come, await ends[1].come];
      const job = await it.gives("CreateJobObjectW", null, null);
      const all = await it.askAll(
        ["SetHandleInformation", input, 1, 1],
        ["SetHandleInformation", output, 1, 1],
        process_({ line: shell, folder: here, input, output, flags: 0x414 }), // CREATE_SUSPENDED
        ["CloseHandle", input],
        ["CloseHandle", output],
      );
      assert.deepEqual(all.map(([is, error]) => [is, error]), Array(5).fill([1, 0]));
      const [process, thread, id] = [0, 4, 8].map((at) => all[2][2].readUInt32LE(at));
      await it.doesAll(limit_(job, true), ["AssignProcessToJobObject", job, process], ["RegisterWaitForSingleObject", process, CALLBACK, n, -1, 8], ["ResumeThread", thread], ["CloseHandle", thread]);
      const one = { job, handle: process, shell: id, held: Buffer.alloc(0), noise: Buffer.alloc(0), process: { stdin } };
      Object.setPrototypeOf(one, Bridge.prototype);
      one.hears(stdout);
      return one;
    };
    const ends = async (n, one, code) => {
      assert.equal(await waited(it), n);
      assert.equal((await it.does("GetExitCodeProcess", one.handle)).readUInt32LE(0), code);
    };
    const [first, second] = [await start(1), await start(2)];
    for (const one of [first, second]) one.type(`ping -n 60 127.0.0.1${end}`), await one.prints("TTL=");
    // Each is at a console of its own.
    await it.presses(first, 0);
    first.type(`echo stopped${end}`);
    await first.prints("stopped");
    second.held = Buffer.alloc(0);
    await second.prints("TTL=");
    first.type(`exit 5${end}`);
    await ends(1, first, 5);
    await it.does("TerminateJobObject", second.job, 9);
    await ends(2, second, 9);
    // Only the shell, and not what it has started.
    const third = await start(3);
    third.type(`start /b ping -n 5 127.0.0.1${end}`);
    await third.prints("TTL=");
    await it.doesAll(limit_(third.job, false), ["TerminateProcess", third.handle, 1], ["CloseHandle", third.job]);
    await ends(3, third, 1);
    third.held = Buffer.alloc(0);
    await third.prints("TTL=");
    // Nobody is told of the end of one that nobody waits for any more.
    const fourth = await start(4);
    const wait = (await it.does("RegisterWaitForSingleObject", fourth.handle, CALLBACK, 44, -1, 8)).readUInt32LE(0);
    await it.ask("UnregisterWait", wait);
    fourth.type(`exit 3${end}`);
    await ends(4, fourth, 3);
    const last = await start(5);
    last.type(`ping -n 60 127.0.0.1${end}`);
    await last.prints("TTL=");
    assert.deepEqual(it.waited, []);
    to.end();
    assert.equal(await it.ended, 0);
    await sleep(300);
    assert.equal(isAlive(last.shell), false);
  });
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
