// Talks to an ssh-bridge as the SSH server does, but without SSH.
//
//   node test.mjs <ssh-bridge> [<what runs it> ...]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [bridge, ...runner] = process.argv.slice(2);
const windows = process.platform === "win32" || /wine/.test(runner.join(" "));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A message, with its parts as they are. */
export const message = (what, ...parts) => {
  const all = parts.map((part) => Buffer.from(part));
  return Buffer.concat([Buffer.from(`${[what, ...all.map(({ length }) => length)].join(" ")}\n`), ...all.flatMap((part) => [part, Buffer.alloc(1)])]);
};

class Bridge {
  constructor(env = {}) {
    const [program, ...args] = [...runner, path.resolve(bridge)];
    this.process = spawn(program, args, { env: { ...process.env, ...env } });
    this.out = this.said = "";
    this.process.stdout.on("data", (data) => (this.out += data.toString("latin1")));
    this.process.stderr.on("data", (data) => (this.said += data));
    this.ended = new Promise((resolve) => this.process.on("close", (code) => ((this.isOver = true), resolve(code))));
  }
  send(...what) {
    this.process.stdin.write(message(...what));
  }
  async until(what, milliseconds = 10_000) {
    for (const end = Date.now() + milliseconds; Date.now() < end && !what(); ) await sleep(10);
    assert.ok(what(), JSON.stringify({ said: this.said, out: this.out.slice(-300) }));
  }
  /** What comes after this word. */
  async heard(word) {
    const line = new RegExp(`\\x01${word}(?: (.*))?\\r?\\n`);
    await this.until(() => line.test(this.said));
    const [, rest = ""] = line.exec(this.said);
    this.said = this.said.replace(line, "");
    return rest;
  }
  async prints(what) {
    await this.until(() => this.out.includes(what));
    const out = this.out;
    this.out = "";
    return out.replace(/\r\n/g, "\n");
  }
}

let failed = 0;
async function test(name, run) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const begun = Date.now();
  const it = new Bridge({ JAN_TEST: "a b" });
  try {
    it.folder = await it.heard("hello");
    await run(it);
    console.log(`  ok    ${name} (${Date.now() - begun} ms)`);
  } catch (error) {
    failed++;
    console.log(`  FAIL  ${name}\n${String(error.stack).replace(/^/gm, "        ")}`);
  }
  it.process.kill("SIGKILL");
}
const here = windows ? "C:\\" : "/";
const [shell, line, end] = windows ? ["cmd", "/D /Q", "\r\n"] : ["sh", "", "\n"];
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

await test("starts a shell, and says its exit code", async (it) => {
  assert.match(it.folder, /jan-ssh-/);
  it.send("S", shell, line, here);
  assert.equal(await it.heard("ready"), "");
  it.send("I", `echo one${end}`);
  await it.prints("one");
  it.send("I", `exit 5${end}`);
  assert.equal(await it.heard("exit"), "5");
  assert.equal(await it.ended, 0);
});
await test("knows the environment, before and after", async (it) => {
  it.send("Q", "JAN_TEST");
  it.send("Q", "JAN_NOTHING");
  assert.equal(await it.heard("value"), "a b");
  assert.equal(await it.heard("value"), "");
  it.send("S", shell, line, here);
  await it.heard("ready");
  it.send("Q", "JAN_TEST");
  assert.equal(await it.heard("value"), "a b");
});
await test("says how to write a path in ASCII", async (it) => {
  const plain = windows ? "C:\\Windows\\x y" : "/x y";
  it.send("A", plain);
  assert.equal(await it.heard("value"), plain);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "中 é "));
  const there = windows && process.platform !== "win32" ? `Z:${folder.replace(/\//g, "\\")}` : folder;
  it.send("A", there);
  const said = await it.heard("value");
  fs.rmdirSync(folder);
  // Windows may have been told to do without short names.
  if (said !== there) assert.match(said, /^[A-Z]:\\[\x20-\x7e]+$/);
  const long = `${plain}${"\u4e2d".repeat(400)}`;
  it.send("A", long);
  assert.equal(await it.heard("value"), long);
});
await test("says what is wrong", async (it) => {
  it.send("S", "no-such-shell", "", here);
  assert.equal(await it.heard("missing"), "");
  it.send("S", shell, line, windows ? "C:\\nowhere" : "/nowhere");
  assert.match(await it.heard("failed"), /./);
  it.send("S", shell, line, here);
  await it.heard("ready");
});
await test("writes files, and takes them with it", async (it) => {
  it.send("S", shell, line, here);
  await it.heard("ready");
  it.send("F", "jan-1.txt", "x y\n\u4e2d");
  const [cat, file] = windows ? ["type", `"${it.folder}\\jan-1.txt"`] : ["cat", `"${it.folder}/jan-1.txt"`];
  it.send("I", `${cat} ${file}${end}echo done${end}`);
  assert.match(Buffer.from(await it.prints("done"), "latin1").toString(), /x y\n\u4e2d/);
  it.send("F", "../out.txt", "no");
  it.send("F", "", "no");
  it.send("D", "jan-1.txt");
  it.send("I", `${cat} ${file}${end}echo gone${end}`);
  assert.doesNotMatch(await it.prints("gone"), /x y/);
  it.send("F", "jan-2.txt", "left");
  it.process.stdin.end();
  await it.ended;
  if (!windows) assert.equal(fs.existsSync(it.folder), false);
});
await test("presses Ctrl+C, and the shell stays", async (it) => {
  it.send("S", shell, line, here);
  await it.heard("ready");
  // As the presets do.
  it.send("I", windows ? `set x=5${end}` : "trap 'break 999 2>/dev/null' INT; x=5\n");
  for (const wait of windows ? ["ping -n 60 127.0.0.1"] : ["sleep 60", "while :; do :; done", "(sleep 60; echo no)"]) {
    it.send("I", `echo begun${end}${wait}${end}`);
    await it.prints("begun");
    await sleep(300);
    // Much that waits to be read does not get in the way.
    it.send("I", `echo x is ${windows ? "%x%" : "$x"}${end}${`echo ${"y".repeat(1000)}${end}`.repeat(300)}`);
    await sleep(200);
    const begun = Date.now();
    it.send("C");
    const out = await it.prints("x is 5");
    assert.doesNotMatch(out, /no/);
    assert.ok(Date.now() - begun < 3000);
    it.send("I", `echo later${end}`);
    await it.prints("later");
  }
});
await test("presses Ctrl+Break", async (it) => {
  it.send("S", shell, line, here);
  await it.heard("ready");
  it.send("I", windows ? `ping -n 4 127.0.0.1${end}` : "trap : QUIT; sh -c 'trap \"echo told; exit\" QUIT; echo TTL=; while :; do sleep 0.1; done'\n");
  await it.prints("TTL=");
  it.send("B");
  await it.prints(windows ? "Control-Break" : "told");
  it.send("I", `echo later${end}`);
  await it.prints("later");
});
await test("types keys where there is a console", async (it) => {
  it.send("S", shell, line, here);
  await it.heard("ready");
  if (windows) {
    it.send("I", `powershell -NoProfile -Command "'on'; 1..2 | %{ $k = [Console]::ReadKey($true); 'told ' + $k.Modifiers + ' ' + $k.Key }" <CON${end}`);
    await it.prints("on\r\n");
    it.send("T", "1 1 70 33 102 2\n1 1 88 0 120 0");
    assert.match(await it.prints(" X"), /told Alt F\n/);
  } else it.send("T", "1 1 0 0 3 0");
  it.send("I", `echo later${end}`);
  await it.prints("later");
});
await test("ends it all when nobody is there any more", async (it) => {
  it.send("S", shell, line, here);
  await it.heard("ready");
  it.send("I", windows ? `ping -n 77 127.0.0.1${end}` : `sleep ${long}\n`);
  await sleep(500);
  const begun = Date.now();
  it.process.stdin.end();
  assert.equal(await it.ended, 0);
  assert.ok(Date.now() - begun < 6000);
  if (!windows) assert.equal(isThere(`sleep\0${long}\0`), false);
});
await test("takes its files with it when it is told to end", async (it) => {
  if (windows) return;
  it.send("S", shell, line, here);
  await it.heard("ready");
  it.process.kill("SIGHUP");
  it.process.kill("SIGTERM");
  it.process.stdin.end();
  assert.equal(await it.ended, 0);
  assert.equal(fs.existsSync(it.folder), false);
});
await test("ends it at once", async (it) => {
  it.send("S", shell, line, here);
  await it.heard("ready");
  it.send("I", windows ? `ping -n 78 127.0.0.1${end}` : `sleep ${long} & sleep ${long}\n`);
  await sleep(500);
  const begun = Date.now();
  it.send("K");
  await it.heard("exit");
  assert.ok(Date.now() - begun < 2000);
  await it.ended;
  if (!windows) assert.equal(isThere(`sleep\0${long}\0`), false);
});
await test("lets everything through as it is", async (it) => {
  const bytes = Buffer.from(Array.from({ length: 300_000 }, (_, n) => (n * 7) % 256));
  if (windows) return;
  it.send("S", "cat", "", here);
  await it.heard("ready");
  // Cut anywhere.
  const all = Buffer.concat([message("I", bytes), message("E")]);
  for (let at = 0; at < all.length; at += 4099) it.process.stdin.write(all.subarray(at, at + 4099));
  assert.equal(await it.heard("exit"), "0");
  await it.ended;
  assert.ok(Buffer.from(it.out, "latin1").equals(bytes));
});
await test("gives the input through a handle", async (it) => {
  if (windows) return;
  it.send("S", "sh", "-c 'cat; cat <&\u0001PIPE\u0001' \"a b\"", here);
  await it.heard("ready");
  it.send("I", "through\n");
  it.send("E");
  assert.equal(await it.heard("exit"), "0");
  assert.equal(it.out, "through\n");
});
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
