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

/** A message, with its parts as they are. */
const message = (number, word, ...parts) => {
  const all = parts.map((part) => Buffer.from(String(part)));
  return Buffer.concat([Buffer.from(`${[number, word, ...all.map(({ length }) => length)].join(" ")}\n`), ...all.flatMap((part) => [part, Buffer.alloc(1)])]);
};

class Bridge {
  constructor(args = [], env = {}) {
    const [program, ...first] = [...runner, path.resolve(bridge)];
    this.process = spawn(program, [...first, ...args], { env: { ...process.env, JAN_TEST: "a b\nc", ...env } });
    this.held = Buffer.alloc(0);
    this.noise = "";
    this.number = 0;
    this.process.stdin.on("error", () => {});
    this.process.stderr.on("data", (data) => (this.noise += data));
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
    return assert.fail(JSON.stringify({ held: this.held.toString("latin1").slice(-300), noise: this.noise }));
  }
  /** The next message. */
  message() {
    return this.until(() => {
      const [line, number, word, lengths] = /^(\d+) (\w+)((?: \d+)*)\n/.exec(this.held.toString("latin1")) || [];
      if (!line) return undefined;
      let at = line.length;
      const parts = lengths.split(" ").slice(1).map(Number).map((n) => this.held.subarray(at, (at += n + 1)).subarray(0, n).toString());
      if (this.held.length < at) return undefined;
      this.held = this.held.subarray(at);
      return [Number(number), word, ...parts];
    });
  }
  /** What comes of asking for that. */
  async ask(word, ...parts) {
    this.send(++this.number, word, ...parts);
    const [number, is, ...rest] = await this.message();
    assert.equal(number, this.number);
    return [is, ...rest];
  }
  async does(word, ...parts) {
    const [is, value] = await this.ask(word, ...parts);
    assert.equal(is, "ok", `${word}: ${value}`);
    return value;
  }
  async hello() {
    const [number, word, protocol, id, words, ...rest] = await this.message();
    assert.deepEqual([number, word, protocol], [0, "hello", "ssh-bridge 1"]);
    Object.assign(this, { id, words: words.split(" "), rest });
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
const [shell, line, end] = windows ? ["cmd", "/D /Q", "\r\n"] : ["sh", "", "\n"];
/** One that is a shell, and one that stays. */
const both = async () => {
  const it = await begin();
  await it.does("start", shell, line, here);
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
  it.type(`echo one${end}`);
  assert.match(await it.prints("one"), /^(.*\n)*one\n$/);
  it.type(`echo wrong 1>&2${end}`);
  await it.prints("wrong");
  it.type(`exit 7${end}`);
  assert.equal(await it.ended, 7);
  assert.equal(it.noise, windows ? "0 exit 1\n7\0" : "");
});
await test("is asked for the environment, and for a path in ASCII", async () => {
  const it = await begin();
  assert.equal(await it.does("variable", "JAN_TEST"), "a b\nc");
  assert.equal(await it.does("variable", "JAN_NOTHING"), "");
  assert.equal(await it.does("short", here), here);
});
await test("says what is wrong, and goes on", async () => {
  const it = await begin();
  assert.deepEqual(await it.ask("start", "no-such-shell", "", here), ["error", "missing", "no-such-shell"]);
  assert.deepEqual((await it.ask("start", shell, line, windows ? "C:\\no such folder" : "/no such folder")).slice(0, 2), ["error", "failed"]);
  assert.deepEqual(await it.ask("dance", "x"), ["error", "unknown", "dance"]);
  assert.deepEqual((await it.ask("write", "../out.txt", "no")).slice(0, 2), ["error", "unknown"]);
  assert.deepEqual((await it.ask("press", "4194303", "ctrl-c")).slice(0, 2), ["error", "failed"]);
  assert.deepEqual(await it.ask("press", it.id, "dance"), ["error", "unknown", "dance"]);
  await it.does("start", shell, line, here);
  it.type(`echo still here${end}`);
  await it.prints("still here");
});
await test("does not start for an answer to what it is", async () => {
  const it = new Bridge(["version"]);
  assert.equal(await it.ended, 0);
  assert.equal(it.held.toString().trim(), "ssh-bridge 1");
});
await test("writes files, and takes them with it", async () => {
  const [it, other] = await both();
  const folder = await other.does("folder");
  assert.match(folder, /jan-ssh-/);
  const text = "x y\n\u4e2d\0z".repeat(20_000);
  await other.does("write", "jan-1.txt", text);
  const file = path.join(folder, "jan-1.txt");
  if (!runner.length) assert.equal(fs.readFileSync(file, "utf8"), text);
  await other.does("write", "jan-2.txt", "read me");
  it.type(`${windows ? "type" : "cat"} "${folder}${windows ? "\\" : "/"}jan-2.txt"${end}`);
  await it.prints("read me");
  await other.does("delete", "jan-2.txt");
  await other.does("delete", "jan-2.txt");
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
    await other.does("press", it.id, "ctrl-c");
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
  await other.does("press", it.id, "ctrl-break");
  await it.prints(windows ? "Control-Break" : "told");
  it.type(`echo later${end}`);
  await it.prints("later");
});
await test("types keys where there is a console", async () => {
  const [it, other] = await both();
  if (windows) {
    it.type(`powershell -NoProfile -Command "'on'; 1..2 | %{ $k = [Console]::ReadKey($true); 'told ' + $k.Modifiers + ' ' + $k.Key }" <CON${end}`);
    await it.prints("on\n");
    await other.does("press", it.id, "keys", "1 1 70 33 102 2\n1 1 88 0 120 0");
    assert.match(await it.prints(" X"), /told Alt F\n/);
  } else assert.deepEqual(await other.ask("press", it.id, "keys", "1 1 0 0 3 0"), ["error", "unknown", "keys"]);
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
  await other.does("kill", it.id, 3000);
  assert.ok(Date.now() - begun < 2000);
  await it.ended;
  assert.equal(isWorking(), false);
  await other.does("kill", it.id, 3000);
});
await test("takes those it watches with it, and no others", async () => {
  const [it, other] = await both();
  const third = await begin();
  await third.does("start", shell, line, here);
  for (const one of [it, third]) await other.does("watch", one.id);
  await other.does("forget", third.id);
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
  const folder = await it.does("folder");
  it.process.kill("SIGHUP");
  it.process.kill("SIGTERM");
  assert.equal(await it.does("variable", "JAN_NOTHING"), "");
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
  const it = await begin();
  await it.does("start", "cat", "", here);
  it.process.stdin.end(bytes);
  assert.equal(await it.ended, 0);
  assert.ok(it.held.equals(bytes));
});
await test("gives the input through a handle", async () => {
  if (windows) return;
  const it = await begin();
  await it.does("start", "sh", "-c 'cat; cat <&\u0001PIPE\u0001; echo \"$0\"' \"a b\"", here);
  it.process.stdin.end("through\n");
  assert.equal(await it.ended, 0);
  assert.equal(it.held.toString(), "through\na b\n");
});

/** A pipe with a name, and whoever comes to it. */
const pipe = (name) => {
  const server = net.createServer({ allowHalfOpen: true });
  const come = new Promise((resolve) => server.once("connection", (socket) => (server.close(), socket.on("error", () => {}), resolve(socket))));
  return new Promise((resolve) => server.listen(name, () => resolve(come)));
};
if (windows && !runner.length)
  await test("opens shells with pipes of their own, over a pair of pipes", async () => {
    const name = `\\\\.\\pipe\\jan-test-${process.pid}`;
    const [input, output] = await Promise.all([pipe(`${name}-in`), pipe(`${name}-out`)]);
    const it = new Bridge([name, "token"]);
    running.add(it);
    it.hears(await output);
    const to = await input;
    it.send = (...what) => to.write(message(...what));
    await it.hello();
    assert.deepEqual(it.rest, ["token"]);
    assert.deepEqual((await it.ask("open", shell, line, here, "", `${name}-none`, `${name}-none`)).slice(0, 2), ["error", "failed"]);
    const all = Object.entries({ ...process.env, JAN_OWN: "\u4e2d e" }).map(([key, value]) => `${key}=${value}\0`).join("");
    const open = async (n) => {
      const ends = await Promise.all([pipe(`${name}-${n}-in`), pipe(`${name}-${n}-out`)]);
      const id = await it.does("open", shell, line, here, all, `${name}-${n}-in`, `${name}-${n}-out`);
      const [stdin, stdout] = await Promise.all(ends);
      const one = { id, held: Buffer.alloc(0), noise: "", process: { stdin } };
      Object.setPrototypeOf(one, Bridge.prototype);
      one.hears(stdout);
      return one;
    };
    const [first, second] = [await open(1), await open(2)];
    first.type(`chcp 65001 >nul${end}echo [%JAN_OWN%]${end}`);
    assert.match(await first.prints("]\n"), /\[\u4e2d e\]\n$/);
    for (const one of [first, second]) one.type(`ping -n 60 127.0.0.1${end}`), await one.prints("TTL=");
    // Each is at a console of its own.
    await it.does("press", first.id, "ctrl-c");
    first.type(`echo stopped${end}`);
    await first.prints("stopped");
    second.held = Buffer.alloc(0);
    await second.prints("TTL=");
    first.type(`exit 5${end}`);
    assert.deepEqual(await it.message(), [0, "exit", first.id, "5"]);
    await it.does("end", first.id);
    await it.does("kill", second.id, 3000);
    assert.deepEqual(await it.message(), [0, "exit", second.id, "1"]);
    const third = await open(3);
    third.type(`ping -n 60 127.0.0.1${end}`);
    await third.prints("TTL=");
    to.end();
    assert.equal(await it.ended, 0);
    await sleep(300);
    assert.equal(isAlive(third.id), false);
  });
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
