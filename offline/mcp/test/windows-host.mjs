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

/** The parts of ssh_exec's answer. */
async function exec(server, command, more = {}) {
  const text = await server.call("ssh_exec", { cwd: "~", command, ...more });
  const part = (name) => (new RegExp(`--- ${name}[^\\n]* ---\\n([^]*?)(?=\\n--- STDERR|$)`).exec(text) || ["", ""])[1].replaceAll("\r\n", "\n").trim();
  return { code: /^ExitCode: (.*)$/m.exec(text)[1], out: part("STDOUT"), err: part("STDERR"), text };
}

/** Every ping that runs, by its id. (WMI is not for users who come by network.) */
const pings = async (server) => (await exec(server, "(Get-Process ping -ErrorAction SilentlyContinue).Id")).out.split("\n").filter(Boolean);

async function useHost(server, account) {
  // In the user's profile: C:\Users\Public is not for those who come by network.
  const home = (await exec(server, "$HOME")).out;
  const remote = `${home}\\ssh test 目录`;
  const at = (name) => `${remote}\\${name}`;
  const here = (name) => path.join(local, `${account} ${name}`);
  await server.call("ssh_exec", { cwd: "~", command: `Remove-Item -Recurse -Force -ErrorAction SilentlyContinue '${remote}'; [void](mkdir '${remote}'); exit 0` });

  await test("knows that it is Windows", async () => {
    const text = await server.call("ssh_connect", {});
    const { platform, shell, transport, fallbackReason, warnings } = JSON.parse(text);
    console.log(`        ${JSON.stringify({ shell, transport, fallbackReason, warnings })}`);
    assert.deepEqual([platform, shell, transport], ["windows", "powershell.exe", "ssh2"]);
    assert.doesNotMatch(text, /127\.0\.0\.1|ssh.user|ssh.admin|by-key/i);
  });
  await test("runs a command in a folder, and reports its output, errors and exit code", async () => {
    const { code, out } = await exec(server, "(Get-Location).Path; 'a \"b\" 中文 é'; \"it's $(1 + 1)\"", { cwd: "C:\\Program Files" });
    assert.equal(out, "C:\\Program Files\na \"b\" 中文 é\nit's 2");
    assert.equal(code, "0");
    const native = await exec(server, "cmd /c 'echo 输出 && echo 错误 1>&2 && exit 7'");
    assert.deepEqual([native.code, native.out, native.err], ["7", "输出", "错误"]);
    const failing = await exec(server, "Get-Item C:\\nowhere");
    assert.deepEqual([failing.code, /nowhere/.test(failing.err), /CLIXML/.test(failing.text)], ["1", true, false], failing.text);
    const nowhere = await exec(server, "'ran'", { cwd: "C:\\No Such" });
    assert.deepEqual([nowhere.code, nowhere.out], ["1", ""]);
    assert.match(nowhere.err, /does not exist[^]*No Such/);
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
    const command = "'begun 中'; [Console]::Error.WriteLine('错误'); Start-Sleep 6; 'end'; exit 4";
    const running = server.request("tools/call", { name: "ssh_exec", arguments: { cwd: "~", command }, _meta: { progressToken: "long" } });
    let said = "";
    for (let i = 0; i < 60 && !/begun[^]*错误|错误[^]*begun/.test(said); i++) {
      await sleep(100);
      said += await ask();
    }
    assert.match(said, /--- STDOUT ---\nbegun 中\n/);
    assert.match(said, /--- STDERR ---\n错误\n/);
    assert.equal(await ask(), "");
    assert.deepEqual(server.notifications, []);
    const { text } = (await running).content[0];
    assert.match(text.replaceAll("\r\n", "\n"), /ExitCode: 4\n--- STDOUT ---\nend\n*$/);
    assert.deepEqual(server.notifications.splice(0).map(({ params }) => params), [{ progressToken: "long", progress: 1, total: 1, message: "ExitCode: 4" }]);
    assert.equal(await ask(), "");
  });
  await test("ends a command that takes too long, with what it started", async () => {
    const before = await pings(server);
    const begun = Date.now();
    const answer = await server.exchange("tools/call", { name: "ssh_exec", arguments: { cwd: "~", command: "cmd /c 'ping -n 60 127.0.0.1 & rem'", timeout_seconds: 4 } });
    assert.match(JSON.stringify(answer), /time(d )?-?out/i);
    assert.ok(Date.now() - begun < 20_000, `took ${Date.now() - begun} ms`);
    await sleep(1500);
    assert.deepEqual((await pings(server)).filter((id) => !before.includes(id)), []);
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
    const { running, exitCode, output } = JSON.parse(await server.call("ssh_bg_status", { job_id: job.jobId }));
    assert.deepEqual([running, exitCode], [false, 5], output);
    assert.match(output, /^开始[^]*line 12[^]*结束/);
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
  assert.match(await server.callError("ssh_exec", { target, cwd: "~", command: "'ran'" }), /ssh_connect/);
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
  },
  "C:\\Program Files\\Git\\bin\\bash": { says: "cat; echo 'a \"b\" 中文 é' '%PATH%'\nfor i in 1 2; do\n  echo $i\ndone\necho 错误 >&2\nexit 7", output: 'a "b" 中文 é %PATH%\n1\n2' },
  "pwsh.exe": { says: "'a \"b\" 中文 é %PATH%'\nforeach ($i in 1..2) {\n  $i\n}\n[Console]::Error.WriteLine('错误')\n$PSVersionTable.PSVersion.Major -gt 5 && $(exit 7)", output: 'a "b" 中文 é %PATH%\n1\n2\nTrue' },
  [`"${node12}"`]: { says: "console.log('a \"b\" 中文 é', '%PATH%');\nconsole.error('错误');\nprocess.exit(7)", output: 'a "b" 中文 é %PATH%' },
};
for (const [shell, { says, output }] of Object.entries(inShells)) {
  await test(`runs commands and jobs in ${shell}`, async () => {
    const server = start({ ...accounts["ssh admin by password"], SHELL: shell });
    try {
      await server.initialize();
      const { code, out, err, text } = await exec(server, says);
      assert.deepEqual([code, out, err], ["7", output, "错误"], text);
      const { jobId: job_id } = JSON.parse(await server.call("ssh_bg_start", { cwd: "~", command: says }));
      let job;
      for (let i = 0; i < 40 && (!job || job.running); i++) {
        await sleep(500);
        job = JSON.parse(await server.call("ssh_bg_status", { job_id }));
      }
      const lines = job.output.replaceAll("\r\n", "\n").trim().split("\n");
      assert.deepEqual([job.exitCode, lines.filter((line) => line !== "错误").join("\n"), lines.length], [7, output, output.split("\n").length + 1], JSON.stringify(job));
    } finally {
      await server.kill();
    }
  });
}
await test("says that a shell is not there", async () => {
  const server = start({ ...accounts["ssh-user by password"], SHELL: "C:\\no\\shell" });
  await server.initialize();
  assert.match((await exec(server, "'ran'")).err, /The shell the user has set for SSH, C:\\no\\shell, is not on that computer/);
  await server.close();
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
