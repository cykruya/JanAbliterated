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
const [STDIN, STDOUT] = [-10, -11];
/** What CreateProcessW takes, with these three handles. */
const process_ = ({ application = null, line, environment = null, folder = null, input = STDIN, output = STDOUT, flags = 0x410 }) => {
  const word = Buffer.alloc(4); // wShowWindow = SW_HIDE, cbReserved2
  const startup = Buffer.concat([u32(68), flat(null), flat(null), flat(null), ...[0, 0, 0, 0, 0, 0, 0, 0x101].map(u32), word, flat(null), ...[input, output, output].map(u32)]);
  return ["StartProcess", application, line, null, null, 1, flags, environment, folder, startup];
};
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

const NAMES = ["StartProcess", "GenerateConsoleCtrlEvent", "TerminateProcess", "WatchProcess", "GetTempFolder", "SaveFile", "DeleteFile", "GetEnvironmentVariable", "GetShortPathName"];
if (windows) NAMES.push("WriteConsoleInput", "CreateFile", "CloseHandle");

class Bridge {
  constructor(args = [], env = {}) {
    const [program, ...first] = [...runner, path.resolve(bridge)];
    this.process = spawn(program, [...first, ...args], { env: { ...process.env, JAN_TEST: "a b\nc \u4e2d\u{1f600}", ...env } });
    this.held = Buffer.alloc(0);
    this.noise = Buffer.alloc(0);
    this.exited = [];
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
    const bytes = () => {
      const count = number();
      return all.subarray(at, (at += count));
    };
    return { method: all.readUInt16LE(0), number, bytes, text: () => bytes().toString("utf16le"), isOver: () => at === length };
  }
  /** What comes of asking for that: `[Return, LastError, ...]`, with what is behind each pointer. */
  async ask(method, ...parts) {
    this.send(method, ...parts);
    let it = await this.message();
    // That may be said at any time.
    for (; it.method === crcOf("ProcessExited"); it = await this.message()) this.exited.push([it.number(), it.number()]);
    assert.equal(it.method, crcOf(method));
    const all = [it.number(), it.number()];
    while (!it.isOver()) all.push(it.bytes());
    return all;
  }
  async does(method, ...parts) {
    const [is, error, value] = await this.ask(method, ...parts);
    assert.notEqual(is, 0, `${method}: ${error}`);
    return value;
  }
  async says(method, ...parts) {
    return (await this.does(method, ...parts)).toString("utf16le");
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
  /** This connection becomes that of a shell. Gives its number. */
  async start(line, more = {}) {
    const it = await this.does(...process_({ line, folder: here, ...more }));
    this.shell = it.readUInt32LE(8);
    return this;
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
  assert.deepEqual(it.noise, windows ? message("ProcessExited", it.shell, 7) : Buffer.alloc(0));
});
await test("is asked for the environment, and for a path in ASCII", async () => {
  const it = await begin();
  assert.equal(await it.says("GetEnvironmentVariable", "JAN_TEST"), "a b\nc \u4e2d\u{1f600}");
  assert.deepEqual(await it.ask("GetEnvironmentVariable", "JAN_NOTHING"), [0, 203]);
  assert.equal(await it.says("GetShortPathName", here), here);
});
await test("says what is wrong, and goes on", async () => {
  const it = await begin();
  assert.deepEqual(await it.ask(...process_({ line: "no-such-shell x" })), [0, 2]);
  assert.deepEqual(await it.ask(...process_({ line: shell, folder: windows ? "C:\\no such folder" : "/no such folder" })), [0, 267]);
  assert.deepEqual(await it.ask("Dance", "x", 7), [0, 120]);
  for (const name of ["../out.txt", ""]) assert.deepEqual(await it.ask("SaveFile", name, "no"), [0, 87]);
  assert.deepEqual(await it.ask("SaveFile", "a"), [0, 87]);
  assert.deepEqual(await it.ask("GenerateConsoleCtrlEvent", 4194300, 0), [0, 87]);
  assert.deepEqual(await it.ask("GenerateConsoleCtrlEvent"), [0, 87]);
  assert.deepEqual(await it.ask("StartProcess", "x"), [0, 87]);
  if (!windows) assert.deepEqual(await it.ask("WriteConsoleInput", it.id, keys({ code: 3 })), [0, 120]);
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
  const folder = await other.says("GetTempFolder");
  assert.match(folder, /jan-ssh-/);
  const text = Buffer.from("x y\n\u4e2d\0z".repeat(20_000));
  await other.does("SaveFile", "jan-1.txt", text);
  const file = path.join(folder, "jan-1.txt");
  if (!runner.length) assert.ok(fs.readFileSync(file).equals(text));
  await other.does("SaveFile", "jan-2.txt", Buffer.from("read me"));
  it.type(`${windows ? "type" : "cat"} "${folder}${windows ? "\\" : "/"}jan-2.txt"${end}`);
  await it.prints("read me");
  await other.does("DeleteFile", "jan-2.txt");
  assert.deepEqual(await other.ask("DeleteFile", "jan-2.txt"), [0, 2]);
  if (!runner.length) assert.deepEqual(fs.readdirSync(folder), ["jan-1.txt"]);
  other.process.stdin.end();
  assert.equal(await other.ended, 0);
  if (!runner.length) assert.equal(fs.existsSync(folder), false);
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
    await other.does("GenerateConsoleCtrlEvent", it.shell, 0);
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
  await other.does("GenerateConsoleCtrlEvent", it.shell, 1);
  await it.prints(windows ? "Control-Break" : "told");
  it.type(`echo later${end}`);
  await it.prints("later");
});
if (windows)
  await test("types keys", async () => {
    const [it, other] = await both();
    it.type(`powershell -NoProfile -Command "'on'; 1..2 | %{ $k = [Console]::ReadKey($true); 'told ' + $k.Modifiers + ' ' + $k.Key }" <CON${end}`);
    await it.prints("on\n");
    await other.does("WriteConsoleInput", it.shell, keys({ key: 0x46, scan: 0x21, code: 0x66, state: 2 }, { key: 0x58, code: 0x78 }));
    assert.match(await it.prints(" X"), /told Alt F\n/);
    it.type(`echo later${end}`);
    await it.prints("later");
  });
/** What it is at, and in the background. */
const work = windows ? `start /b ping -n 78 127.0.0.1 >nul${end}ping -n 78 127.0.0.1${end}` : `sleep ${long} & sleep ${long}\n`;
const isWorking = () => !windows && isThere(`sleep\0${long}\0`);
await test("ends a shell with all it has started", async () => {
  const [it, other] = await both();
  it.type(work);
  await sleep(700);
  assert.equal(isWorking(), !windows);
  const begun = Date.now();
  await other.does("TerminateProcess", it.shell, 1, 1, 3000);
  assert.ok(Date.now() - begun < 2000);
  await it.ended;
  assert.equal(isWorking(), false);
  await other.does("TerminateProcess", it.shell, 1, 1, 3000);
});
await test("takes those it watches with it, and no others", async () => {
  const [it, other] = await both();
  const third = await (await begin()).start(shell);
  for (const one of [it, third]) await other.does("WatchProcess", one.shell, 1);
  await other.does("WatchProcess", third.shell, 0);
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
  const folder = await it.says("GetTempFolder");
  it.process.kill("SIGHUP");
  it.process.kill("SIGTERM");
  assert.equal(await it.says("GetTempFolder"), folder);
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
  if (windows) return;
  const it = await (await begin()).start("sh -c 'cat; cat <&\u0001PIPE\u0001; echo \"$0\"' \"a b\"");
  it.process.stdin.end("through\n");
  assert.equal(await it.ended, 0);
  assert.equal(it.held.toString(), "through\na b\n");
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
    const file = (what, access) => ["CreateFile", `${name}-${what}`, access, 0, null, 3, 0x110000, 0]; // OPEN_EXISTING, SECURITY_IDENTIFICATION
    assert.deepEqual(await it.ask(...file("none", 0x80000000)), [0xffffffff, 2]);
    assert.deepEqual(await it.ask(...process_({ line: shell, input: 0x7ffffff0, output: 0x7ffffff0 })), [0, 6]);
    const open = async (n) => {
      const ends = await Promise.all([pipe(`${name}-${n}-in`), pipe(`${name}-${n}-out`)]);
      const [from, back] = [(await it.ask(...file(`${n}-in`, 0x80000100)))[0], (await it.ask(...file(`${n}-out`, 0x40000080)))[0]];
      const [stdin, stdout] = [await ends[0].come, await ends[1].come];
      const started = await it.does(...process_({ line: shell, folder: here, input: from, output: back }));
      for (const handle of [from, back]) await it.does("CloseHandle", handle);
      const one = { shell: started.readUInt32LE(8), held: Buffer.alloc(0), noise: Buffer.alloc(0), process: { stdin } };
      Object.setPrototypeOf(one, Bridge.prototype);
      one.hears(stdout);
      return one;
    };
    const exited = async () => {
      if (it.exited.length > 0) return it.exited.shift();
      const said = await it.message();
      assert.equal(said.method, crcOf("ProcessExited"));
      return [said.number(), said.number()];
    };
    const [first, second] = [await open(1), await open(2)];
    for (const one of [first, second]) one.type(`ping -n 60 127.0.0.1${end}`), await one.prints("TTL=");
    // Each is at a console of its own.
    await it.does("GenerateConsoleCtrlEvent", first.shell, 0);
    first.type(`echo stopped${end}`);
    await first.prints("stopped");
    second.held = Buffer.alloc(0);
    await second.prints("TTL=");
    first.type(`exit 5${end}`);
    assert.deepEqual(await exited(), [first.shell, 5]);
    await it.does("TerminateProcess", first.shell, 1, 0, 0);
    await it.does("TerminateProcess", second.shell, 9, 1, 3000);
    assert.deepEqual(await exited(), [second.shell, 9]);
    // Only the shell, and not what it has started.
    const third = await open(3);
    third.type(`start /b ping -n 5 127.0.0.1${end}`);
    await third.prints("TTL=");
    await it.does("TerminateProcess", third.shell, 1, 0, 3000);
    assert.deepEqual(await exited(), [third.shell, 1]);
    third.held = Buffer.alloc(0);
    await third.prints("TTL=");
    const last = await open(4);
    last.type(`ping -n 60 127.0.0.1${end}`);
    await last.prints("TTL=");
    to.end();
    assert.equal(await it.ended, 0);
    await sleep(300);
    assert.equal(isAlive(last.shell), false);
  });
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
