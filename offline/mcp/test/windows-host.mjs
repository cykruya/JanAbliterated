// Uses the SSH server with a Windows machine: this one, after windows-host.ps1.
//
//   node test/windows-host.mjs [--node <node.exe to test>] [--server <its .js>]
//
// For a throwaway machine too: it writes this user's known_hosts and ssh config,
// and changes the shell sshd starts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "./client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: options } = parseArgs({
  options: {
    node: { type: "string", default: process.execPath },
    server: { type: "string", default: path.join(here, "..", "dist", "ssh.js") },
  },
});
const { SSH_TEST_BIN: bin, SSH_TEST_PORT: port, SSH_TEST_PASSWORD: password, SSH_TEST_KEY: key } = process.env;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Windows' own ssh, as the user would have it: the server asks it for the
// configuration and for what is in known_hosts.
process.env.PATH = `${bin};${process.env.PATH}`;
const ssh = path.join(bin, "ssh.exe");
const sshFolder = path.join(os.homedir(), ".ssh");
fs.mkdirSync(sshFolder, { recursive: true });
fs.rmSync(path.join(sshFolder, "known_hosts"), { force: true });
fs.writeFileSync(
  path.join(sshFolder, "config"),
  [["by-key", "ssh-user"], ["admin-by-key", '"ssh admin"']]
    .map(([name, user]) => `Host ${name}\n  HostName 127.0.0.1\n  Port ${port}\n  User ${user}\n  IdentityFile "${key.replaceAll("\\", "/")}"\n`)
    .join("\n"),
);

const local = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "ssh test é "));
const address = `127.0.0.1:${port}`;
/** What a user may have set, by the name of the test. */
const accounts = {
  "ssh-user by password": { HOST: address, USER: "ssh-user", PASSWORD: password },
  "ssh-user by key": { HOST: "by-key" },
  "ssh admin by password": { HOST: address, USER: "ssh admin", PASSWORD: password },
  "ssh admin by key": { HOST: "admin-by-key" },
};
const start = (settings) => {
  const all = { MODEL_DECIDES: "false", HOST: "", USER: "", PASSWORD: "", SHELL: "powershell.exe", LOCAL_FOLDERS: local, ...settings };
  const env = Object.fromEntries(Object.entries(all).map(([name, value]) => [`SSH_REMOTE_MCP_${name}`, value]));
  return new Client(path.resolve(options.node), [path.resolve(options.server)], { env, cwd: local });
};

let failed = 0;
async function test(what, run) {
  const begun = Date.now();
  try {
    await run();
    console.log(`  ok    ${what} (${Date.now() - begun} ms)`);
  } catch (error) {
    failed++;
    console.log(`  FAIL  ${what} (${Date.now() - begun} ms)\n${String(error.stack || error).replace(/^/gm, "        ")}`);
  }
}

/** The parts of what a shell has printed: whether it is a new one, the exit code of the command or of the shell, and the rest. */
function parts(printed) {
  const text = printed.replaceAll("\r\n", "\n");
  const [, isNew, out, code, ended] = /^(\[new shell\]\n)?([^]*?)\n*(?:Exit code: (-?\d+)|\[exit (-?\d+)\])?\s*$/.exec(text);
  return { isNew: Boolean(isNew), out: out.trim(), code: code || ended, hasEnded: Boolean(ended), text };
}
const exec = async (server, command, more = {}) => parts(await server.call("ssh_exec", { command, ...more }));

/** Every ping that runs, by its id. (WMI is not for users who come by network.) */
const pings = async (server) => (await exec(server, "(Get-Process ping -ErrorAction SilentlyContinue).Id")).out.split("\n").filter(Boolean);

/** Has a command stopped after some seconds. */
async function stops(server, command) {
  const before = await pings(server);
  const begun = Date.now();
  assert.match(await server.callError("ssh_exec", { command, timeout_seconds: 3 }), /timed out after 3s, and was stopped with Ctrl\+C/);
  assert.ok(Date.now() - begun < 7_000, `took ${Date.now() - begun} ms`);
  assert.deepEqual((await pings(server)).filter((id) => !before.includes(id)), []);
}

async function useHost(server, account) {
  // In the user's profile: C:\Users\Public is not for those who come by network.
  const home = (await exec(server, "$HOME")).out;
  const remote = `${home}\\ssh test 目录`;
  const at = (name) => `${remote}\\${name}`;
  const here = (name) => path.join(local, `${account} ${name}`);
  await exec(server, `Remove-Item -Recurse -Force -ErrorAction SilentlyContinue '${remote}'; [void](mkdir '${remote}')`);

  await test("knows that it is Windows", async () => {
    const text = await server.call("ssh_connect", {});
    const { platform, shell, transport, fallbackReason, warnings } = JSON.parse(text);
    console.log(`        ${JSON.stringify({ shell, transport, fallbackReason, warnings })}`);
    assert.deepEqual([platform, shell, transport], ["windows", "powershell.exe", "ssh2"]);
    assert.doesNotMatch(text, /127\.0\.0\.1|ssh.user|ssh.admin|by-key/i);
  });
  await test("runs a command in a folder, and reports its output, errors and exit code", async () => {
    const { code, out } = await exec(server, "Set-Location 'C:\\Program Files'; (Get-Location).Path; 'a \"b\" 中文 é'; \"it's $(1 + 1)\"");
    assert.equal(out, "C:\\Program Files\na \"b\" 中文 é\nit's 2");
    assert.equal(code, "0");
    const native = await exec(server, "cmd /c 'echo 输出 && echo 错误 1>&2 && exit 7'");
    assert.deepEqual([native.code, native.out], ["7", "输出 \n错误"]);
    const failing = await exec(server, "Get-Item C:\\nowhere");
    assert.deepEqual([failing.code, /nowhere/.test(failing.out), /CLIXML/.test(failing.text)], ["1", true, false], failing.text);
  });
  await test("keeps the shell, until it ends itself or the connection is closed", async () => {
    assert.deepEqual(await exec(server, "$JanTest = '一'; $env:JAN_TEST = 'é'; Set-Location $HOME").then(({ isNew, code }) => [isNew, code]), [false, "0"]);
    const tell = "\"[$JanTest$env:JAN_TEST] $(Get-Location)\"";
    assert.equal((await exec(server, tell)).out, `[一é] ${home}`);
    const ended = await exec(server, "exit 5; 'on'");
    assert.deepEqual([ended.code, ended.hasEnded, ended.out], ["5", true, ""]);
    const next = await exec(server, tell);
    const folder = `${home}\\AppData\\Roaming\\JanAbliterated\\ssh-workspace\\threads\\default`;
    assert.deepEqual([next.isNew, next.out], [true, `[] ${folder}`]);
    await exec(server, "$JanTest = 1");
    await server.call("ssh_disconnect", {});
    assert.equal((await exec(server, tell)).out, `[] ${folder}`);
  });
  await test("gives every chat its own, also at the same time", async () => {
    const inChat = async (id, command) => parts((await server.request("tools/call", { name: "ssh_exec", arguments: { command }, _meta: { "jan/chat": { id } } })).content[0].text).out;
    await Promise.all(["a", "b"].map((id) => inChat(id, `$JanTest = '${id}'; $PID`)));
    assert.deepEqual(await Promise.all(["b", "a"].map((id) => inChat(id, "$JanTest"))), ["b", "a"]);
    const id = await inChat("a", "$PID");
    const isThere = async () => (await exec(server, `[bool](Get-Process -Id ${id} -ErrorAction SilentlyContinue)`)).out;
    assert.equal(await isThere(), "True");
    const folder = await inChat("a", "Set-Content 'é 一.txt' x; attrib +r 'é 一.txt'; $PWD.Path");
    assert.match(folder, /\\threads\\a$/);
    server.send({ method: "jan/chat/closed", params: { id: "a" } });
    await sleep(4000);
    assert.equal(await isThere(), "False");
    assert.equal((await exec(server, `Test-Path '${folder}', '${folder.slice(0, -1)}b'`)).out, "False\nTrue");
    server.send({ method: "jan/chat/closed", params: { id: "b" } });
  });
  await test("runs a long command", async () => {
    // Longer than Windows lets a command line be, and nothing to compress.
    const long = crypto.randomBytes(40_000).toString("base64");
    const { code, out } = await exec(server, `$long = '${long}'\n$long.Length\n$long.Substring($long.Length - 20)`);
    assert.deepEqual([code, out], ["0", `${long.length}\n${long.slice(-20)}`]);
  });
  await test("says what a command has printed when it is asked, and by itself only that it has ended", async () => {
    server.notifications.length = 0;
    const ask = async () => ((await server.request("jan/progress", { progressToken: "long" })).message || "").replaceAll("\r\n", "\n");
    const command = "'begun 中'; [Console]::Error.WriteLine('错误'); Start-Sleep 6; 'end'; cmd /c 'exit 4'";
    const running = server.request("tools/call", { name: "ssh_exec", arguments: { command }, _meta: { progressToken: "long" } });
    let said = "";
    for (let i = 0; i < 60 && !/begun[^]*错误|错误[^]*begun/.test(said); i++) {
      await sleep(100);
      said += await ask();
    }
    assert.match(said, /begun 中\n错误\n/);
    assert.equal(await ask(), "");
    assert.deepEqual(server.notifications, []);
    const { text } = (await running).content[0];
    assert.match(text.replaceAll("\r\n", "\n"), /^end\n+Exit code: 4$/);
    assert.deepEqual(server.notifications.splice(0).map(({ params }) => params), [{ progressToken: "long", progress: 1, total: 1 }]);
    assert.equal(await ask(), "");
  });
  await test("stops a command that takes too long, with what it started, and keeps the shell", async () => {
    await exec(server, "$JanTest = 1");
    await stops(server, "cmd /c 'ping -n 60 127.0.0.1 & rem'");
    await stops(server, "$JanTest = 2; Start-Sleep 60");
    assert.deepEqual(await exec(server, "$JanTest").then(({ isNew, out }) => [isNew, out]), [false, "2"]);
  });
  await test("writes, reads, edits, lists and searches files", async () => {
    const file = at("子 文件夹\\配置 1.txt");
    await server.call("ssh_write", { path: file, content: "第一行\r\nzwei ü\r\nthree\r\n" });
    assert.match(await server.callError("ssh_write", { path: file, content: "x" }), /overwrite/);
    const read = await server.call("ssh_read", { path: file });
    assert.match(read, /第一行[^]*zwei ü[^]*three/);
    await server.call("ssh_edit", { path: file, edits: [{ old_text: "zwei ü", new_text: "二 €" }], expected_sha256: /SHA256: (\w+)/.exec(read)[1] });
    assert.equal((await exec(server, `[IO.File]::ReadAllText('${file}') | ConvertTo-Json`)).out, JSON.stringify("第一行\r\n二 €\r\nthree\r\n"));
    await server.call("ssh_write", { path: file, content: "new\n", overwrite: true });
    assert.match(await server.call("ssh_ls", { path: at("子 文件夹") }), /配置 1\.txt/);
    assert.match(await server.call("ssh_find", { path: at(""), pattern: "*.txt" }), /配置 1\.txt/);
    assert.match(await server.call("ssh_grep", { path: at(""), pattern: "^new" }), /配置 1\.txt/);
    // UTF-16LE with the mark and without it; the large one is read there.
    for (const mark of ["$true", "$false"]) {
      for (const lines of [3, 100_000]) {
        const ini = at(`子 文件夹\\utf16 ${mark} ${lines}.ini`);
        const written = await exec(server, `$all = @('[一]') + @('name=值 é') * ${lines} + @('letzte=ü')\n[IO.File]::WriteAllLines('${ini}', $all, (New-Object Text.UnicodeEncoding $false, ${mark}))`);
        assert.equal(written.code, "0", written.text);
        assert.match(await server.call("ssh_read", { path: ini, start_line: lines + 1 }), new RegExp(`${lines + 1}: name=值 é\\r\\n${lines + 2}: letzte=ü`));
        assert.match(await server.call("ssh_grep", { path: ini, pattern: "^letzte=ü$" }), /letzte=ü/);
        await server.call("ssh_edit", { path: ini, edits: [{ old_text: "letzte=ü", new_text: "最后=二" }] });
        const { out } = await exec(server, `$b = [IO.File]::ReadAllBytes('${ini}')\n($b[0] -eq 255), [Text.Encoding]::Unicode.GetString($b).EndsWith("值 é\`r\`n最后=二\`r\`n")`);
        assert.equal(out, `${mark === "$true" ? "True" : "False"}\nTrue`);
      }
    }
  });
  await test("transfers files and folders", async () => {
    const data = crypto.randomBytes(9_000_000);
    for (const name of ["up ü", "down", "one.bin"]) if (fs.existsSync(here(name))) fs.rmSync(here(name), { recursive: true });
    fs.mkdirSync(here("up ü/内"), { recursive: true });
    fs.writeFileSync(path.join(here("up ü"), "big.bin"), data);
    fs.writeFileSync(path.join(here("up ü"), "内", "empty.txt"), "");
    fs.writeFileSync(path.join(here("up ü"), "内", "名.txt"), "名\n");
    await server.call("ssh_upload", { local_path: here("up ü"), remote_path: at("传"), recursive: true });
    await server.call("ssh_download", { remote_path: at("传"), local_path: here("down"), recursive: true });
    assert.ok(fs.readFileSync(path.join(here("down"), "big.bin")).equals(data));
    assert.equal(fs.readFileSync(path.join(here("down"), "内", "名.txt"), "utf8"), "名\n");
    assert.equal(fs.readFileSync(path.join(here("down"), "内", "empty.txt"), "utf8"), "");
    await server.call("ssh_upload", { local_path: path.join(here("up ü"), "big.bin"), remote_path: at("one.bin") });
    await server.call("ssh_download", { remote_path: at("one.bin"), local_path: here("one.bin") });
    assert.ok(fs.readFileSync(here("one.bin")).equals(data));
  });
  await test("starts a job that goes on without the connection", async () => {
    const job = JSON.parse(await server.call("ssh_bg_start", { cwd: remote, command: "'开始'; 1..12 | ForEach-Object { \"line $_\"; Start-Sleep 1 }; cmd /c 'echo 结束 & exit 5'" }));
    await sleep(1500);
    const early = JSON.parse(await server.call("ssh_bg_status", { job_id: job.jobId }));
    assert.equal(early.running, true, JSON.stringify(early));
    await server.call("ssh_disconnect", {});
    await sleep(16_000);
    const { running, output } = JSON.parse(await server.call("ssh_bg_status", { job_id: job.jobId }));
    assert.equal(running, false);
    assert.match(output, /^开始[^]*line 12[^]*结束\s+Exit code: 5\s+$/);
  });
  await test("ends a job with what it started", async () => {
    const before = await pings(server);
    const added = async () => (await pings(server)).filter((id) => !before.includes(id));
    const job = JSON.parse(await server.call("ssh_bg_start", { cwd: "~", command: "cmd /c 'ping -n 60 127.0.0.1 & rem'" }));
    await sleep(3000);
    assert.equal((await added()).length, 1);
    await server.call("ssh_bg_kill", { job_id: job.jobId });
    await sleep(1000);
    assert.deepEqual(await added(), []);
  });
}

const node = execFileSync(options.node, ["--version"], { encoding: "utf8" }).trim();
let version;
try {
  version = execFileSync(ssh, ["-V"], { stdio: "pipe" }).toString();
} catch {}
console.log(`Testing ${options.server} with Node.js ${node} and ${execFileSync("cmd", ["/d", "/c", `"${ssh}" -V 2>&1`], { encoding: "utf8", windowsVerbatimArguments: true }).trim() || version}`);

console.log("\nThe first time");
await test("trusts the computer from then on, as ssh does", async () => {
  const server = start(accounts["ssh-user by password"]);
  await server.initialize();
  assert.equal((await exec(server, "'ran'")).out, "ran");
  await server.close();
  console.log(fs.readFileSync(path.join(sshFolder, "known_hosts"), "latin1").replace(/^(\S+ \S+).*$/gm, "        known_hosts: $1").trimEnd());
  execFileSync(ssh, ["-o", "StrictHostKeyChecking=yes", "-o", "BatchMode=yes", "by-key", "exit"], { stdio: "inherit" });
});

console.log("\nWhere the model says");
await test("connects with the password the model gives", async () => {
  const server = start({ MODEL_DECIDES: "true" });
  await server.initialize();
  const target = `ssh admin@${address}`;
  assert.match(await server.callError("ssh_exec", { target, command: "'ran'" }), /ssh_connect/);
  assert.equal(JSON.parse(await server.call("ssh_connect", { target, password })).target, target);
  assert.equal((await exec(server, "$env:USERNAME", { target })).out, "ssh admin");
  await server.close();
});

console.log("\nOther shells");
const node12 = path.resolve(options.node);
const inShells = {
  "cmd.exe": {
    says: "@echo off\necho a \"b\" 中文 é ^& %%PATH%%\nfor %%i in (1 2) do echo %%i\necho 错误 1>&2\nexit /b 7",
    output: 'a "b" 中文 é & %PATH%\n1\n2',
    keeps: ["@set JAN_TEST=一& cd /d C:\\Windows", "@echo %JAN_TEST% %CD%", "一 C:\\Windows"],
    waits: ["@ping -n 60 127.0.0.1\n@echo went on", "@for /l %%i in (0,0,1) do @rem"],
  },
  "C:\\Program Files\\Git\\bin\\bash.exe": {
    says: "cat; echo 'a \"b\" 中文 é' '%PATH%'\nfor i in 1 2; do\n  echo $i\ndone\necho 错误 >&2\n(exit 7)",
    output: 'a "b" 中文 é %PATH%\n1\n2',
    keeps: ["jan_test=一; cd /c/Windows", "echo $jan_test $PWD", "一 /c/Windows"],
    waits: ["ping -n 60 127.0.0.1; echo went on", "sleep 60; echo went on", "while :; do :; done"],
  },
  "pwsh.exe": {
    says: "'a \"b\" 中文 é %PATH%'\nforeach ($i in 1..2) {\n  $i\n}\n[Console]::Error.WriteLine('错误')\n$PSVersionTable.PSVersion.Major -gt 5 && $(exit 7)",
    output: 'a "b" 中文 é %PATH%\n1\n2\nTrue',
    keeps: ["$JanTest = '一'; cd C:\\Windows", "\"$JanTest $PWD\"", "一 C:\\Windows"],
    waits: ["ping -n 60 127.0.0.1; 'went on'", "Start-Sleep 60; 'went on'"],
  },
  "python.exe": {
    says: "import os, sys\nprint('a \"b\" 中文 é', '%PATH%')\nfor i in 1, 2:\n    print(i)\nsys.stdout.flush()\nprint('错误', file=sys.stderr, flush=True)\nos._exit(7)",
    output: 'a "b" 中文 é %PATH%\n1\n2',
    keeps: ["import os; jan_test = '一'; os.chdir('C:/Windows')", "print(jan_test, os.getcwd())", "一 C:\\Windows"],
    waits: ["import subprocess; subprocess.run('ping -n 60 127.0.0.1'); print('went on')", "import time; time.sleep(60); print('went on')"],
  },
  [`"${node12}"`]: { says: "console.log('a \"b\" 中文 é', '%PATH%');\nconsole.error('错误');\nprocess.exit(7)", output: 'a "b" 中文 é %PATH%' },
};
for (const [shell, { says, output, keeps, waits = [] }] of Object.entries(inShells)) {
  const server = start({ ...accounts["ssh admin by password"], SHELL: shell });
  await server.initialize();
  await test(`runs commands and jobs in ${shell}`, async () => {
    const isRight = ({ code, out, text }) => {
      const lines = out.split("\n");
      assert.deepEqual([code, lines.filter((line) => line.trim() !== "错误").join("\n"), lines.length], ["7", output, output.split("\n").length + 1], text);
    };
    isRight(await exec(server, says));
    const { jobId: job_id } = JSON.parse(await server.call("ssh_bg_start", { cwd: "~", command: says }));
    let job;
    for (let i = 0; i < 40 && (!job || job.running); i++) {
      await sleep(500);
      job = JSON.parse(await server.call("ssh_bg_status", { job_id }));
    }
    isRight({ ...parts(job.output), ...(job.exitCode === undefined ? {} : { code: String(job.exitCode) }), text: JSON.stringify(job) });
  });
  if (keeps) {
    await test(`keeps ${shell}, and stops commands there with Ctrl+C`, async () => {
      const [set, tell, told] = keeps;
      const long = `${"x".repeat(100)}\n`.repeat(3000);
      await exec(server, set);
      assert.equal((await exec(server, tell)).out, told);
      if (/bash/.test(shell)) assert.equal((await exec(server, `cat <<'END' | wc -c\n${long}END`)).out, String(long.length));
      for (const command of waits) {
        const text = await server.callError("ssh_exec", { command, timeout_seconds: 2 });
        assert.match(text, /timed out after 2s, and was stopped with Ctrl\+C/, command);
        assert.doesNotMatch(text, /went on\r?$/m);
        assert.equal((await exec(server, tell)).out, told, command);
      }
      const left = execFileSync("tasklist", ["/fi", "imagename eq ping.exe", "/nh"], { encoding: "utf8" });
      assert.doesNotMatch(left, /ping/i);
    });
  }
  await server.kill();
}
console.log("\nLine by line");
const presets = JSON.parse(fs.readFileSync(path.join(here, "../../../src-tauri/plugins/tauri-plugin-agent-tools/shell-presets.json"), "utf8"));
/** By preset: two commands and what they print, one that takes long, with a line after it. */
const typed = {
  powershell: [["$x = '中 é'\nif ($true) {\n  'in'\n}\nelse {\n  'no'\n}", "in"], ["$x; cmd /c exit 7", "中 é", "7"], "ping -n 60 127.0.0.1 >$null\n'on'"],
  pwsh: [["$x = '中 é'\nif ($true) {\n  'in'\n}\nelse {\n  'no'\n}", "in"], ["$x; cmd /c exit 7", "中 é", "7"], "Start-Sleep 60\n'on'"],
  cmd: [["set x=5", ""], ["for %i in (1 2) do @echo %i %x%\ncmd /c exit 7", "1 5\n2 5", "7"], "ping -n 60 127.0.0.1 >nul\necho on"],
  bash: [["x='中 é'\nf() {\n  echo \"f $1\"\n}\nf 1", "f 1"], ["echo \"$x\"; (exit 7)", "中 é", "7"], "sleep 60\necho on"],
  python: [["x = '中 é'\ndef f(y):\n    return 'f ' + y\n\nprint(f('1'))", "f 1"], ["print(x)", "中 é"], "import time; time.sleep(60)\nprint('on')"],
};
for (const [preset, [first, second, long]] of Object.entries(typed)) {
  await test(`runs commands as if they were typed: ${preset}`, async () => {
    const { id, name, ...form } = presets.find((one) => one.id === preset);
    const settings = Object.entries(form).map(([field, value]) => [field === "commandExt" ? "COMMANDEXT" : field.replace(/[A-Z]/g, "_$&").toUpperCase(), [].concat(value).join("\n")]);
    const server = start({ ...accounts["ssh-user by password"], ...Object.fromEntries(settings) });
    await server.initialize();
    for (const [command, output, code = "0"] of [first, second]) {
      const is = await exec(server, command);
      assert.deepEqual([is.out, is.code], [output, code], `${command}: ${is.text}`);
    }
    const text = await server.callError("ssh_exec", { command: long, timeout_seconds: 2 });
    assert.match(text, /timed out after 2s, and was stopped with Ctrl\+C/);
    assert.equal((await exec(server, second[0])).out, second[1]);
    await server.kill();
  });
}

await test("ends the output where the shell shows the terminator", async () => {
  const server = start({ ...accounts["ssh-user by password"], SHELL: "cmd.exe", LINE_END: "crlf", POSTFIX: "@echo on\nrem $(RNG)", TERMINATOR: "$(RNG)" });
  await server.initialize();
  assert.match(await server.call("ssh_exec", { command: "set x=5" }), /^\[new shell\]\nset x=5\n[^]*>rem\s*$/);
  assert.match(await server.call("ssh_exec", { command: "echo [%x%]" }), /^echo \[%x%\]\n\[5\]\n[^]*>rem\s*$/);
  await server.kill();
});

await test("says that a shell is not there", async () => {
  const server = start({ ...accounts["ssh-user by password"], SHELL: "C:\\no\\shell" });
  await server.initialize();
  assert.match(await server.callError("ssh_exec", { command: "'ran'" }), /The shell the user has set for SSH, C:\\no\\shell, is not on that computer/);
  await server.close();
});
console.log("\nWithout ssh-bridge");
{
  const formOf = (id) => {
    const { name, ...form } = presets.find((preset) => preset.id === id);
    return Object.fromEntries(Object.entries(form).map(([field, value]) => [field === "commandExt" ? "COMMANDEXT" : field.replace(/[A-Z]/g, "_$&").toUpperCase(), [].concat(value).join("\n")]));
  };
  for (const [id, set, tell, wait] of [
    ["powershell-file", "$x = 'a  b'; cd C:\\Windows", "\"$x $PWD\"", "'begun'; ping -n 60 127.0.0.1; 'no'"],
    ["cmd-file", "@set x=a  b& cd /d C:\\Windows", "@echo %x% %CD%", "@echo begun\n@ping -n 60 127.0.0.1\n@echo no"],
    ["bash-file", "x='a  b'; cd /c/Windows", "echo \"$x C:\\\\Windows\"", "echo begun; ping -n 60 127.0.0.1; echo no"],
  ]) {
    await test(`has two channels for ${id}`, async () => {
      const server = start({ ...accounts["ssh admin by password"], ...formOf(id), CONNECTION: "two-channels" });
      await server.initialize();
      try {
        assert.deepEqual(await exec(server, set).then(({ isNew, code }) => [isNew, code]), [true, "0"]);
        assert.equal((await exec(server, tell)).out, "a  b C:\\Windows");
        const text = await server.callError("ssh_exec", { command: wait, timeout_seconds: 3 });
        assert.match(text, /was stopped with Ctrl\+C[^]*begun/);
        assert.doesNotMatch(text, /^no\r?$/m);
        assert.equal((await exec(server, tell)).out, "a  b C:\\Windows");
        assert.deepEqual(await exec(server, "exit 5").then(({ code, hasEnded }) => [code, hasEnded]), ["5", true]);
      } finally {
        await server.kill();
      }
    });
  }
  await test("has one terminal, whatever that looks like", async () => {
    const server = start({ ...accounts["ssh admin by password"], ...formOf("cmd"), CONNECTION: "terminal" });
    await server.initialize();
    try {
      await exec(server, "set x=5");
      const { text } = await exec(server, "echo it is %x%");
      console.log(`        ${JSON.stringify(text.slice(0, 500))}`);
      assert.match(text, /it is 5/);
      assert.match(await server.callError("ssh_exec", { command: "ping -n 60 127.0.0.1", timeout_seconds: 3 }), /was stopped with Ctrl\+C/);
      assert.match((await exec(server, "echo it is %x%")).text, /it is 5/);
    } finally {
      await server.kill();
    }
  });
}

await test("leaves nothing behind when it is killed", async () => {
  const shells = () => execFileSync("tasklist", ["/v", "/fo", "csv", "/nh"], { encoding: "latin1", maxBuffer: 1e8 }).split("\n").filter((line) => /ssh-user/.test(line) && /^"(powershell|ping|cmd)/i.test(line));
  const server = start(accounts["ssh-user by password"]);
  await server.initialize();
  assert.equal((await exec(server, "1")).out, "1");
  server.request("tools/call", { name: "ssh_exec", arguments: { command: "ping -n 60 127.0.0.1" } }).catch(() => {});
  await sleep(1500);
  assert.notDeepEqual(shells(), []);
  await server.kill();
  for (let i = 0; i < 20 && shells().length > 0; i++) await sleep(1000);
  assert.deepEqual(shells(), []);
});

/** What the SSH server starts for a command. */
const shells = {
  "cmd.exe": null,
  "Windows PowerShell": "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  "PowerShell 7": "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
};
for (const [shell, file] of Object.entries(shells)) {
  if (file) execFileSync("reg", ["add", "HKLM\\SOFTWARE\\OpenSSH", "/v", "DefaultShell", "/d", file, "/f"]);
  for (const account of Object.keys(accounts).slice(0, file ? 1 : 4)) {
    console.log(`\n${shell}, ${account}`);
    const server = start(accounts[account]);
    try {
      await server.initialize();
      await useHost(server, account);
      await test("ends in order", () => server.close());
    } catch (error) {
      failed++;
      console.log(`  FAIL  ${error.stack}`);
    } finally {
      await server.kill();
    }
  }
}
execFileSync("reg", ["delete", "HKLM\\SOFTWARE\\OpenSSH", "/v", "DefaultShell", "/f"]);
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
