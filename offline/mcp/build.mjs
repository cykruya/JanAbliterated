// Bundles Jan's default MCP servers into dist/<name>.js, one file each, that
// Node.js 12.20.1 (the version Visual Studio 2019 carries) runs as they are:
// no node_modules, no npx or uvx, nothing downloaded.
//
//   npm ci && npm run build          (needs Node.js 20.19 or later, any platform)
//   node build.mjs fetch             (only that one)
//
// Each server is built twice. The first build is only scanned (tools/scan.mjs)
// for what Node.js 12.20.1 lacks; the second loads the polyfills for exactly
// that before anything else. It is scanned again, and the build fails when it
// still needs something Node.js 12.20.1 does not have, or a module that is not
// one of its builtins.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { notices } from "./tools/notices.mjs";
import { NODE12, scan } from "./tools/scan.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, "dist");
const src = (...parts) => path.join(root, "src", ...parts);
const slash = (file) => file.split(path.sep).join("/");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const packageDir = (name) => path.join(root, "node_modules", ...name.split("/"));
const packageJson = (name) => readJson(path.join(packageDir(name), "package.json"));

// ---------------------------------------------------------------- servers --

/** What the scan finds in several bundles that is never reached, and why. */
const CORE_JS = {
  "Bun": "after `globalThis.Bun &&`",
  "Deno": "after `globalThis.Deno &&`",
  "ActiveXObject": "in a `try`, for Internet Explorer",
  "Symbol.sham": "undefined with native symbols, as core-js expects",
};
const SDK = {
  ...CORE_JS,
  // PerRequestHTTPServerTransport, which only an HTTP entry point constructs.
  "Response": "Streamable HTTP only",
  "ReadableStream": "Streamable HTTP only",
};

/** `allow`: what the scan may find in this bundle. */
const SERVERS = {
  filesystem: { allow: SDK },
  "sequential-thinking": { allow: SDK },
  serper: { allow: SDK },
  fetch: { allow: SDK },
  ssh: {
    allow: {
      ...SDK,
      "self": "tweetnacl and ssh2's Poly1305 in a browser",
      "XMLHttpRequest": "ssh2's Poly1305 in a browser",
      "WebAssembly.instantiateStreaming": "ssh2's Poly1305, after `typeof`",
      "crypto.getRandomValues": "tweetnacl in a browser",
      "crypto.createMac": "ssh2, once it has tried it; it has another Poly1305",
      "crypto.encapsulate": "ssh2, once it has found ML-KEM",
      "crypto.decapsulate": "ssh2, once it has found ML-KEM",
    },
  },
};

// -------------------------------------------------------------- polyfills --

const corejs = (...modules) => modules.map((name) => `core-js/modules/${name}.js`);
const own = (name) => [src("polyfills", `${name}.js`)];

/**
 * What provides each thing Node.js 12.20.1 lacks, in the order the polyfills
 * load. The names are those scan() reports: a global, `module.export`, or a
 * language method. `null`: known to be missing, with nothing here to provide
 * it, so its use fails the build.
 */
const POLYFILLS = [
  // The language.
  ["at", corejs("es.array.at", "es.string.at-alternative", "es.typed-array.at")],
  ["findLast", corejs("es.array.find-last", "es.typed-array.find-last")],
  ["findLastIndex", corejs("es.array.find-last-index", "es.typed-array.find-last-index")],
  ["toReversed", corejs("es.array.to-reversed", "es.typed-array.to-reversed")],
  ["toSorted", corejs("es.array.to-sorted", "es.typed-array.to-sorted")],
  ["toSpliced", corejs("es.array.to-spliced")],
  ["replaceAll", corejs("es.string.replace-all")],
  ["isWellFormed", corejs("es.string.is-well-formed")],
  ["toWellFormed", corejs("es.string.to-well-formed")],
  ["Object.hasOwn", corejs("es.object.has-own")],
  ["Object.groupBy", corejs("es.object.group-by")],
  ["Map.groupBy", corejs("es.map.group-by")],
  ["Array.fromAsync", corejs("es.array.from-async")],
  ["Promise.any", corejs("es.aggregate-error", "es.promise.any")],
  ["Promise.withResolvers", corejs("es.promise.with-resolvers")],
  ["Promise.try", corejs("es.promise.try")],
  ["AggregateError", corejs("es.aggregate-error")],
  ["Symbol.dispose", corejs("es.symbol.dispose")],
  ["Symbol.asyncDispose", corejs("es.symbol.async-dispose")],
  ["error cause", corejs("es.error.cause")],
  ["iterator helper", null],
  ["WeakRef", null],
  ["FinalizationRegistry", null],
  // The web.
  ["atob", corejs("web.atob")],
  ["btoa", corejs("web.btoa")],
  ["structuredClone", corejs("web.structured-clone")],
  ["URL.canParse", corejs("web.url.can-parse")],
  ["URL.parse", corejs("web.url.parse")],
  ["performance", own("performance")],
  ["Event", own("event-target")],
  ["EventTarget", own("event-target")],
  ["AbortController", own("abort-controller")],
  ["AbortSignal", own("abort-controller")],
  ["DOMException", own("dom-exception")],
  ["crypto", own("crypto")],
  ["fetch", own("fetch")],
  ["Headers", own("fetch")],
  ["Request", own("fetch")],
  ["Response", own("fetch")],
  ["File", own("placeholders")],
  // Node.js.
  ["crypto.randomUUID", own("crypto")],
  ["buffer.isUtf8", own("buffer")],
  ["base64url", own("buffer")],
  ["fs.rm", own("fs-rm")],
  ["fs.rmSync", own("fs-rm")],
  ["fs/promises.rm", own("fs-rm")],
  ["util.getSystemErrorMessage", own("util")],
  ["util.stripVTControlCharacters", own("util")],
  ["util.parseArgs", own("parse-args")],
  ["closeAllConnections", null],
];

const ITERATOR_HELPERS = ["map", "filter", "take", "drop", "flatMap", "toArray", "some", "every", "find", "reduce", "forEach"];

/** How scan() tells a use of the methods above from another with that name. */
const FEATURES = {
  ...Object.fromEntries(
    POLYFILLS.map(([name]) => name)
      .filter((name) => /^(at|find|to|replaceAll|is|close)/.test(name) && !name.includes("."))
      .map((name) => [name, true]),
  ),
  // map.keys().map(…): only on what certainly is an iterator.
  ...Object.fromEntries(
    ITERATOR_HELPERS.map((name) => [
      name,
      ({ object }) =>
        object.type === "CallExpression" &&
        object.arguments.length === 0 &&
        object.callee.type === "MemberExpression" &&
        ["keys", "values", "entries"].includes(object.callee.property.name) &&
        "iterator helper",
    ]),
  ),
  // x.toString("base64url"), Buffer.from(x, "base64url"), hash.digest("base64url")
  ...Object.fromEntries(
    ["toString", "from", "digest"].map((name) => [
      name,
      (node, ancestors) => {
        const call = ancestors[ancestors.length - 2];
        return (
          call.type === "CallExpression" &&
          call.callee === node &&
          call.arguments.some((argument) => argument.type === "Literal" && argument.value === "base64url") &&
          "base64url"
        );
      },
    ]),
  ),
};

/** Builtin modules Node.js 12.20.1 lacks. */
const BUILTIN_SHIMS = {
  "dns/promises": "dns-promises.js",
  "fs/promises": "fs-promises.js",
  "readline/promises": "readline-promises.js",
  "stream/promises": "stream-promises.js",
  "timers/promises": "timers-promises.js",
};

/** Optional modules, each required inside a `try` or by code never reached. */
const NOT_BUNDLED = [
  // node-fetch: for textConverted()
  "encoding",
  // ssh2: which cipher is fastest on this CPU, and native ciphers
  "cpu-features",
  "./crypto/build/Release/sshcrypto.node",
];

// ---------------------------------------------------------- source patches --

/** The version of an installed package, as source code. */
const versionOf = (name) => JSON.stringify(packageJson(name).version);

/** What to import for a file of src/ssh. */
const sshFile = (file) => JSON.stringify(slash(src("ssh", file)));

/** A path on the other computer may be one in the folder of the conversation: see src/ssh/chat-folder.js. */
const inChatFolder = [/resolveExplicitRemotePath\(conn\.environment\.platform, ([\w.]+), conn\.environment\.home, ("[^"]+")\)/g, (all, value, label) => `await remotePathOf(conn, ${value}, ${label})`];
const importRemotePath = () => `import { remotePath as remotePathOf } from ${sshFile("chat-folder.js")};\n`;

/**
 * Edits to a package's file: [what, by what]. `what` has to be there exactly
 * once, or more often if it is a global expression, so an update that changes it
 * fails the build instead of the server.
 */
const PATCHES = {
  // The beginning and the end of a file with the line ends they have.
  "@modelcontextprotocol/server-filesystem/dist/lib.js": [
    ['normalizeLineEndings(Buffer.concat(chunks).toString("utf-8"))', () => 'Buffer.concat(chunks).toString("utf-8")'],
    ['lines.push(line.endsWith("\\r") ? line.slice(0, -1) : line);', () => "lines.push(line);"],
  ],
  // Read package.json, which is not there, for the version they report.
  "@modelcontextprotocol/server-filesystem/dist/version.js": [
    ["export const SERVER_VERSION = resolvePackageVersion();", () => `export const SERVER_VERSION = ${versionOf("@modelcontextprotocol/server-filesystem")};`],
  ],
  "@modelcontextprotocol/server-sequential-thinking/dist/version.js": [
    ["export const SERVER_VERSION = resolvePackageVersion();", () => `export const SERVER_VERSION = ${versionOf("@modelcontextprotocol/server-sequential-thinking")};`],
  ],
  "serper-search-scrape-mcp-server/build/server.js": [
    ['const { version } = createRequire(import.meta.url)("../package.json");', () => `const version = ${versionOf("serper-search-scrape-mcp-server")};`],
  ],
  "ssh-remote-mcp/dist/server.js": [
    ['createRequire(import.meta.url)("../package.json")', () => `{ version: ${versionOf("ssh-remote-mcp")} }`],
    // Another configuration could name a ProxyCommand, which runs here.
    [/( {12})ssh_config: z\s+\.string\(\)\s+\.optional\(\)\s+\.describe\("[^"]+"\),\n( {8}\},\n {8}annotations: \{\n {12}readOnlyHint: true)/, (all, indent, rest) => rest],
    [/ {12}ssh_config: z\s+\.string\(\)\s+\.optional\(\)\s+\.describe\("[^"]+"\),\n(?= {12}reconnect: z)/, () => ""],
    // See src/ssh/settings.js, src/ssh/progress.js, src/ssh/chats.js and src/ssh/session.js.
    [/^/, () => `import { adapt, explained, limits, output, visible } from ${sshFile("settings.js")};\nimport { offerProgress } from ${sshFile("progress.js")};\nimport { closeAll, offerChats, perChat } from ${sshFile("chats.js")};\nimport { runInShell } from ${sshFile("session.js")};\nimport { logOf } from ${sshFile("jobs.js")};\nimport { shellOn, syntax } from ${sshFile("terminal.js")};\nimport { GO_BACK } from ${sshFile("chat-folder.js")};\n${importRemotePath()}`],
    ["const pool = options.pool ?? new ConnectionPool(options.poolOptions);\n    const bgManager = new BackgroundJobManager();", () => "const { pool, bgManager } = perChat(ConnectionPool, BackgroundJobManager, options.poolOptions);"],
    ["await pool.dispose();", () => "await closeAll();"],
    ["const server = new McpServer({\n        name: SERVER_NAME,\n        version: SERVER_VERSION,\n    }, {\n        instructions: MCP_INSTRUCTIONS,\n    });", (all) => all.replace("new McpServer(", "adapt(offerProgress(offerChats(new McpServer(").replace(/\);$/, "), z), z), z);")],
    [/const cwd = resolveExplicitRemotePath\([^\n]*\n\s+const result = await conn\.adapter\.exec\([^]*?return okText\(parts\.join\("\\n"\)\);/, () => "await runInShell(conn, args.command, { output: extra.call.watch(args.max_output_bytes), call: extra.call, seconds: args.timeout_seconds ?? limits.commandSeconds, signal: extra.signal });\n        return okText(extra.call.untold());"],
    // Only when it is asked for, but for the end.
    [/void extra\s+\.sendNotification\(\{\s+method: "notifications\/progress",\s+params: (\{[^]*?\n {12}\}),\s+\}\)\s+\.catch\([^]*?\n {8}\}\);/, (all, params) => `extra.call.progress = ${params.replace(/\s+progressToken: token,/, "")};`],
    [/const token = extra\._meta\?\.progressToken;\s+if \(token === undefined\)\s+return undefined;/, () => ""],
    ["JSON.stringify(payload, null, 2)", () => "JSON.stringify(visible(payload), null, 2)"],
    ["normalizeErrorMessage(category, pool.policyStore.redact(rawMessage))", () => "normalizeErrorMessage(category, explained(category, pool.policyStore.redact(rawMessage)))"],
    ["            shell: conn.environment.shell,", () => "            shell: shellOn(conn.environment.platform, conn.environment.shell),"],
    [/"Execute a command synchronously on a remote Unix [^\n]*?on timeout or cancellation\."/, () => '"Run a command on the remote computer, in the shell the user has set, and get what it prints. " + syntax()'],
    ["- ssh_exec and ssh_bg_start require explicit `cwd` (use '~' for system-wide commands like systemctl/df). Execution aborts if cwd does not exist.", () => "- ssh_exec runs commands in a shell that stays, starting in that folder: `cd` holds for the next command. ssh_bg_start aborts if its `cwd` does not exist."],
    ["- All remote paths MUST be explicit absolute paths (/etc/..., C:\\\\...) or home-relative ~/... paths.", () => "- Remote paths are absolute (/etc/..., C:\\\\...), home-relative (~/...) or relative to the folder that this conversation has on the remote computer. It is deleted together with the conversation."],
    [/const REMOTE_PATH_DESC = .*/, () => 'const REMOTE_PATH_DESC = "Path on the remote computer: absolute (e.g. /etc/nginx/nginx.conf or C:\\\\Services\\\\app.json), ~/..., or relative to the folder of this conversation, in which the shell starts";'],
    [/const REMOTE_CWD_DESC = .*/, () => 'const REMOTE_CWD_DESC = "Folder on the remote computer to start in: absolute, ~/... or relative to the folder of this conversation (default: that folder). Aborts if it does not exist.";'],
    ['"Start a non-interactive detached background command on a remote Unix or Windows server. Output', () => '"Start a non-interactive detached background command on the remote computer, in the shell the user has set. " + syntax(true) + " Output'],
    // Not the version its authors know.
    ["| EOL: ${res.eol} | SHA256: ${res.sha256}${res.truncated", () => '| EOL: ${res.eol}${res.encoding ? ` | Encoding: ${res.encoding}` : ""} | SHA256: ${res.sha256}${res.truncated'],
    ['z.string().describe("Full UTF-8 text content to write")', () => 'z.string().describe("Full text content to write")'],
    ['            eol: z\n                .enum(["preserve", "lf", "crlf"])', (all) => `            encoding: z.enum(["utf-8", "utf-16le"]).optional().default("utf-8").describe("Encoding of the file (default: utf-8)"),\n${all}`],
    ["            eol: args.eol,\n", (all) => `            encoding: args.encoding,\n${all}`],
    ["return okJson(st);", () => "return okJson(logOf(bgManager.getRecord(args.job_id), st, output));"],
    [/\.max\(600\)(\s+\.optional\(\)\s+)\.default\(60\)(\s+)\.describe\("Timeout in seconds \(default: 60, max: 600\)"\)/, (all, a) => `.max(limits.mostCommandSeconds)${a}.describe(limits.commandText)`],
    [/\.max\(4 \* 1024 \* 1024\)(\s+\.optional\(\)\s+)\.default\(256 \* 1024\)(\s+)\.describe\("Max stdout\/stderr bytes captured per stream \(default: 262144\)"\)/, (all, a, b) => `.max(limits.mostOutputBytes)${a}.default(limits.outputBytes)${b}.describe(\`Bytes of the output to keep, half of them from its beginning and half from its end (default: \${limits.outputBytes})\`)`],
    inChatFolder,
    [/    "Tool bug reporting \(IMPORTANT\):",\n.*\n.*\n/, () => "    GO_BACK,\n"],
  ],
  "ssh-remote-mcp/dist/errors.js": [
    // Tells the model to send the user to the authors.
    [/        return \(`\$\{header\}\\n`\n\s+\+ `Note: This appears to be an internal bug[^]*?\);\n/, () => "        return header;\n"],
    // What src/ssh/settings.js refuses is no bug.
    ["/readOnly=true|blocked by denyHosts|not listed in allowHosts/i", () => "/readOnly=true|blocked by denyHosts|not listed in allowHosts|SSH_REMOTE_MCP_LOCAL_FOLDERS/i"],
  ],
  // See src/ssh/settings.js.
  "ssh-remote-mcp/dist/config/hosts-policy.js": [
    [/^/, () => `import { limits, secretsFor } from ${sshFile("settings.js")};\n`],
    ["this._config.idleTimeoutSeconds ?? 900", () => "this._config.idleTimeoutSeconds ?? limits.idleSeconds"],
    ["Math.max(30, secs)", () => "secs"],
    ["entry?.connectTimeoutSeconds ?? 10", () => "entry?.connectTimeoutSeconds ?? limits.connectSeconds"],
    ["        if (password && password.length >= 3)\n", (all) => `        const own = secretsFor(endpoint);\n        password = password || own.password;\n        passphrase = passphrase || own.passphrase;\n${all}`],
  ],
  // An account of Windows may have a space in its name.
  "ssh-remote-mcp/dist/config/target.js": [
    ["CONTROL_CHARS.test(raw) || /\\s/.test(raw)", () => 'CONTROL_CHARS.test(raw) || /\\s/.test(raw.slice(raw.lastIndexOf("@") + 1))'],
    ['assertSafeIdentifier("SSH username", username);', () => 'assertSafeIdentifier("SSH username", username.replace(/ /g, "_"));'],
  ],
  "ssh-remote-mcp/dist/transport/openssh-client.js": [
    // The user may want no limit.
    [" || connectTimeout > 600) {", () => ") {"],
    ["must be an integer from 1 to 600 seconds", () => "must be an integer from 1"],
    // See src/ssh/remote.js.
    ["const redirectStdin = winSsh && !hasInput;", () => "const redirectStdin = winSsh && !hasInput && !options.attach;"],
    ["                if (hasInput) {\n                    child.stdin?.end(options.input);", (all) => all.replace("if (hasInput) {", "if (options.attach) {\n                    options.attach(child.stdin);\n                }\n                else if (hasInput) {")],
    ["/[\\s\\0\\r\\n]/.test(options.target)", () => '/[\\s\\0\\r\\n]/.test(options.target.slice(options.target.lastIndexOf("@") + 1))'],
  ],
  // See src/ssh/host-keys.js.
  "ssh-remote-mcp/dist/config/ssh-config.js": [
    // The user may want no limit.
    [" || connectTimeout > 600) {", () => ") {"],
    [/(?<=(?:p\]|args), )1[05]_000(?=\))/g, (usual) => `limits.whileConnecting(${parseInt(usual, 10)}) * 1000`],
    // What the user has set counts, or what .ssh/config says.
    ["keepaliveInterval: ", (all) => `${all}limits.silenceSeconds ? Math.ceil(limits.silenceSeconds / 3) * 1000 : `],
    ["keepaliveCountMax: ", (all) => `${all}limits.silenceSeconds ? 3 : `],
    ["algorithms: buildAlgorithms(openSsh)", () => "algorithms: knownFirst(withOld(buildAlgorithms(openSsh)), knownHostKeysForFingerprint)"],
    [/^/, () => `import { knownFirst } from ${sshFile("host-keys.js")};\nimport { withOld } from ${sshFile("old-servers.js")};\nimport { limits, noteIdentity } from ${sshFile("settings.js")};\nimport { answerFor } from ${sshFile("without-openssh.js")};\n`],
    // An account of Windows may have a space in its name.
    ["if (!target || target.startsWith(\"-\") || /[\\s\\0\\r\\n]/.test(target))", () => "if (!target || target.startsWith(\"-\") || /[\\s\\0\\r\\n]/.test(target.slice(target.lastIndexOf(\"@\") + 1)))"],
    ["    const resolvedPolicy = context.policyFor?.(identity);", (all) => `    noteIdentity(identity);\n${all}`],
    // ssh asks the user about a computer it does not know, which cannot be done
    // here: it is trusted the first time, and then has to stay the same.
    ['strictChecking === "accept-new"', () => '!["yes", "true"].includes(strictChecking)'],
    // See src/ssh/without-openssh.js.
    ["export async function runLocalCommand(executable, args, timeoutMilliseconds) {\n", (all) => `${all}    try {\n        return await runProgram(executable, args, timeoutMilliseconds);\n    }\n    catch (error) {\n        if (error.code !== "ENOENT")\n            throw error;\n        return answerFor(executable, args);\n    }\n}\nfunction runProgram(executable, args, timeoutMilliseconds) {\n`],
  ],
  // As in Jan's own shell: the PowerShell every Windows has, not one that may be there.
  "ssh-remote-mcp/dist/adapters/detect.js": [
    [/^/, () => `import { limits } from ${sshFile("settings.js")};\n`],
    [/\{ timeoutSeconds: 10 \}/g, () => "{ timeoutSeconds: limits.whileConnecting(10) }"],
    ['            return ["pwsh", "powershell"];', () => '            return ["powershell", "pwsh"];'],
    ['return ["bash", "sh", "pwsh", "powershell"];', () => 'return ["bash", "sh", "powershell", "pwsh"];'],
    // Asks a Unix shell, which Windows may have from Git, and gets a wrong answer.
    // Without it, the one that does not start is passed over.
    ["const exists = await remoteCommandExists(executor, order[0]);", () => "const exists = undefined;"],
    // See src/ssh/old-windows.js.
    [/^/, () => `import { WindowsBySftp } from ${sshFile("old-windows.js")};\n`],
    ['    throw new Error("Could not detect a supported', (all) => `    try {\n        const adapter = new WindowsBySftp(executor);\n        return { adapter, environment: await adapter.inspectEnvironment(), warnings };\n    }\n    catch (error) {\n        failures.push(\`Windows without PowerShell: \${compactText(error.message, 200)}\`);\n    }\n${all}`],
  ],
  // See src/ssh/windows-processes.js.
  "ssh-remote-mcp/dist/adapters/windows.js": [
    [/^/, () => `import { endTree } from ${sshFile("windows-processes.js")};\nimport { encodingIn } from ${sshFile("encoding.js")};\nimport { limits } from ${sshFile("settings.js")};\n`],
    ["const SFTP_STAGE_RPC_TIMEOUT_MS = 15_000;\n", () => ""],
    [/SFTP_STAGE_RPC_TIMEOUT_MS/g, () => "(limits.fileSeconds(15) * 1000)"],
    ["Math.floor(remainingSeconds(15) * 1_000)", () => "Math.floor(remainingSeconds(limits.fileSeconds(15)) * 1_000)"],
    ["Math.min(20, remainingSeconds(20))", () => "Math.min(limits.fileSeconds(20), remainingSeconds(limits.fileSeconds(20)))"],
    ["wrappedPowerShellScript(body)), { timeoutSeconds: 15 });", (all) => all.replace("15", "limits.whileConnecting(15)")],
    ["    runScript(script, options = {}, checked = true) {\n", (all) => `${all}        options = { ...options, timeoutSeconds: limits.fileSeconds(options.timeoutSeconds) };\n`],
    // With the line ends of the file, which ReadLines takes away.
    [/foreach \(\$line in \[IO\.File\]::ReadLines\(\$p\)\) \{[^]*?\n\}\n/, () => `\$reader = [IO.StreamReader]::new(\$p, \${encodingIn("$p")})
try {
  \$buffer = [char[]]::new(1048576)
  \$rest = ''
  while ((\$n = \$reader.Read(\$buffer, 0, \$buffer.Length)) -gt 0) {
    \$parts = (\$rest + [string]::new(\$buffer, 0, \$n)).Split([char]10)
    \$rest = \$parts[-1]
    for (\$i = 0; \$i -lt \$parts.Length - 1; \$i++) {
      \$total += 1
      if (\$total -ge \${s} -and \$total -le \${e}) { [Console]::Out.Write(\$parts[\$i] + [char]10) }
    }
  }
  if (\$rest) {
    \$total += 1
    if (\$total -ge \${s} -and \$total -le \${e}) { [Console]::Out.Write(\$rest + [char]10) }
  }
} finally { \$reader.Dispose() }
`],
    ["foreach ($text in [IO.File]::ReadLines($file.FullName)) {", () => 'foreach ($text in [IO.File]::ReadLines($file.FullName, ${encodingIn("$file.FullName")})) {'],
    ["\n& taskkill.exe /PID $rootProcessId /T /F 2>$null | Out-Null", () => '${endTree("$rootProcessId")}'],
  ],
  "ssh-remote-mcp/dist/adapters/unix.js": [
    [/^/, () => `import { limits } from ${sshFile("settings.js")};\n`],
    ["    runControl(script, options = {}) {\n", (all) => `${all}        options = { ...options, timeoutSeconds: limits.fileSeconds(options.timeoutSeconds) };\n`],
    ["`)}`, { input: content, signal, timeoutSeconds: 120 });", (all) => all.replace("120", "limits.fileSeconds(120)")],
    ["+ drainHold, { timeoutSeconds: 15 });", (all) => all.replace("15", "limits.whileConnecting(15)")],
  ],
  "ssh-remote-mcp/dist/ops/background.js": [
    [/timeoutSeconds: (\d+),/g, (all, usual) => `timeoutSeconds: limits.fileSeconds(${usual}),`],
    [/^/, () => `import { limits } from ${sshFile("settings.js")};\nimport { endTree, runner, runnerArguments, startDetached } from ${sshFile("windows-processes.js")};\nimport { jobFor } from ${sshFile("jobs.js")};\nimport { shellOn } from ${sshFile("terminal.js")};\n${importRemotePath()}`],
    inChatFolder,
    ["        const jobId = `bg-${randomBytes(6).toString(\"hex\")}`;", (all) => `${all}\n        const job = await jobFor(conn, input.command, cwd);`],
    [/this\.jobs\.set\(jobId, record\);/g, (all) => `job.remember(record);\n            ${all}`],
    ["      & taskkill.exe /PID $pidVal /T /F 2>$null | Out-Null", () => '${endTree("$pidVal")}'],
    ['$txt -split "\\`r?\\`n"', () => '$txt -split "\\`n"'],
    [/        const runnerScript = \[[^]*?const encodedRunner = encodePowerShell\(runnerScript\);\n/, () => '        const folder = `ssh-mcp-bg-${jobId}`;\n        const runnerScript = runner(folder, utf8BytesExpression(cwd), job.onWindows(powerShellTextExpression));\n'],
    ["$commandPath = Join-Path $dir 'command.ps1'", () => "$runnerPath = Join-Path $dir 'runner.ps1'"],
    ["[IO.File]::WriteAllText($commandPath, (${powerShellTextExpression(input.command)}), $utf8Bom)", () => "[IO.File]::WriteAllText($runnerPath, (${powerShellTextExpression(runnerScript)}), $utf8)"],
    [/\n\$proc = Start-Process -FilePath .*/, () => "${startDetached(psExe, runnerArguments(folder))}"],
    ['            platform: "windows",\n            shell,', () => '            platform: "windows",\n            shell: shellOn("windows"),'],
    // What reports on a job and ends it is PowerShell, whatever runs the command.
    ["const statusPlan = buildPowerShellExecution(record.shell,", () => "const statusPlan = buildPowerShellExecution(conn.environment.shell,"],
    ["const killPlan = buildPowerShellExecution(record.shell,", () => "const killPlan = buildPowerShellExecution(conn.environment.shell,"],
    ['"$shell_bin" -c "$cmd" >>', () => '(eval "$cmd") >>'],
    ["bg_cmd=${shellQuote(input.command)}", () => "${job.filesOnUnix}\nbg_cmd=${shellQuote(job.onUnix)}"],
    ['                platform: "unix",\n                shell,', () => '                platform: "unix",\n                shell: shellOn("unix", shell),'],
  ],
  // See src/ssh/encoding.js and src/ssh/text.js. Files are shown and edited with the
  // line ends they have.
  "ssh-remote-mcp/dist/ops/file-ops.js": [
    [/^/, () => `import { decode, newFile, encode } from ${sshFile("encoding.js")};\nimport { edited } from ${sshFile("text.js")};\n${importRemotePath()}`],
    inChatFolder,
    ['const normalized = text.replace(/\\r\\n/g, "\\n");\n    const allLines', () => "const normalized = text;\n    const allLines"],
    ['ranged.text.replace(/\\r\\n/g, "\\n").replace(/\\n$/, "")', () => 'ranged.text.replace(/\\n$/, "")'],
    ['let working = rawText.replace(/\\r\\n/g, "\\n");', () => "let working = rawText;"],
    [/let count = 0;\s+let searchFrom = 0;\s+while \(true\) \{[^]*?\n {8}\}\n/, () => "const { text, count } = edited(working, edit);\n"],
    [/if \(edit\.replace_all\) \{[^]*?\n {8}\}\n {8}else \{[^]*?\n {8}\}\n/, () => "working = text;\n        totalReplacements += count;\n"],
    ['const finalText = eol === "crlf" ? working.replace(/\\n/g, "\\r\\n") : working;', () => "const finalText = working;"],
    ['beforeText.replace(/\\r\\n/g, "\\n"), applied.updatedText.replace(/\\r\\n/g, "\\n")', () => "beforeText, applied.updatedText"],
    [/if \(isLikelyBinary\(raw\)\) \{(\s+throw new Error\(`Remote file appears)/, (all, rest) => `const file = decode(raw);\n    if (!file) {${rest}`],
    ['const text = raw.toString("utf8");\n    const eol', () => "const text = file.text;\n    const eol"],
    ["            eol,\n            sha256: digest,\n            truncated: false,", (all) => `            encoding: file.encoding,\n${all}`],
    ["        sizeBytes: raw.length,\n        eol,", (all) => `        encoding: file.encoding,\n${all}`],
    ['const buf = Buffer.from(text, "utf8");', () => "const buf = newFile(text, input.encoding);"],
    [/if \(isLikelyBinary\(raw\)\) \{(\s+throw new Error\(`Refusing)/, (all, rest) => `const file = decode(raw);\n        if (!file) {${rest}`],
    ['if (isLikelyBinary(Buffer.from(ranged.text, "utf8"))) {', () => 'if (isLikelyBinary(Buffer.from(ranged.text, "utf8")) || ranged.text.includes("\\ufffd")) {'],
    ['const beforeText = raw.toString("utf8");', () => "const beforeText = file.text;"],
    ['const afterBuf = Buffer.from(applied.updatedText, "utf8");', () => "const afterBuf = encode(applied.updatedText, file.encoding);"],
  ],
  // See src/ssh/sftp.js.
  "ssh-remote-mcp/dist/transport/ssh2-client.js": [
    [/^/, () => `import { limits } from ${sshFile("settings.js")};\nimport { openSftp } from ${sshFile("sftp.js")};\n`],
    [/\}, 20_000\);/g, () => "}, limits.whileConnecting(20) * 1000);"],
    [/"([\w ]+ timed out after )20s"/g, (all, text) => `\`${text}\${limits.whileConnecting(20)}s\``],
    // See src/ssh/remote.js.
    ["connection.exec(command, (error, channel) => {", () => "connection.exec(command, options.pty ? { pty: options.pty } : {}, (error, channel) => {"],
    ["channel.end(options.input);", (all) => `options.attach ? options.attach(channel) : ${all}`],
    ["dependencies.maxChannels ?? 6", () => "dependencies.maxChannels ?? 7"],
    ["connection.sftp((err, wrapper) => {", () => "openSftp(connection, (err, wrapper) => {"],
  ],
  "ssh2/lib/client.js": [
    ["function reqSubsystem(chan, name, cb) {", (all) => `${all}\n  if (chan._client.sftpCommand) return reqExec(chan, chan._client.sftpCommand, {}, cb);`],
  ],
  "ssh-remote-mcp/dist/ops/transfer.js": [
    ["const DEFAULT_STALL_TIMEOUT_MS = 60_000;", () => `import { limits } from ${sshFile("settings.js")};`],
    [/DEFAULT_STALL_TIMEOUT_MS/g, () => "(limits.fileSeconds(60) * 1000)"],
    ["const SFTP_RPC_TIMEOUT_MS = 30_000;\n", () => ""],
    [/\bSFTP_RPC_TIMEOUT_MS/g, () => "(limits.fileSeconds(30) * 1000)"],
    ['import { expandLocalPath, resolveExplicitRemotePath } from "../config/target.js";', () => `import { resolveExplicitRemotePath } from "../config/target.js";\nimport { localPath as localPathOf } from ${sshFile("settings.js")};\n${importRemotePath()}`],
    inChatFolder,
    [/(async function uploadToRemote[^]*?const localPath = )expandLocalPath\(/, (all, before) => `${before}localPathOf(`],
    [/(async function downloadFromRemote[^]*?const localPath = )expandLocalPath\(/, (all, before) => `${before}localPathOf(`],
  ],
};

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const patched = new Set();
const plugin = {
  name: "node12",
  setup(build) {
    const shim = (file) => ({ path: src("shims", file) });
    build.onResolve({ filter: /^(node:)?[a-z_]+\/promises$/ }, ({ path: id }) => {
      const file = BUILTIN_SHIMS[id.replace(/^node:/, "")];
      return file ? shim(file) : undefined;
    });
    build.onResolve({ filter: new RegExp(`^(${NOT_BUNDLED.join("|")})$`) }, () => shim("not-bundled.js"));
    // Streamable HTTP: see src/shims/stdio-only.js.
    build.onResolve({ filter: /^@modelcontextprotocol\/node$/ }, () => shim("stdio-only.js"));
    build.onResolve({ filter: /^\.\/http\.js$/ }, ({ importer }) =>
      /node_modules\/(@modelcontextprotocol\/server-|serper-search-scrape-mcp-server\/)/.test(slash(importer))
        ? shim("stdio-only.js")
        : undefined,
    );
    // node-fetch only wants URL from it, and prefers the builtin one.
    build.onResolve({ filter: /^whatwg-url$/ }, ({ importer }) =>
      /node_modules\/node-fetch\//.test(slash(importer)) ? { path: "url", external: true } : undefined,
    );
    for (const [file, edits] of Object.entries(PATCHES)) {
      const filter = new RegExp(`node_modules/${file.replace(/[.\\]/g, "\\$&")}$`.replace(/\//g, "[\\\\/]"));
      build.onLoad({ filter }, ({ path: loaded }) => {
        let contents = readFileSync(loaded, "utf8");
        for (const [from, to] of edits) {
          const count = (contents.match(new RegExp(from instanceof RegExp ? from.source : escape(from), "g")) || []).length;
          if (from.global ? count === 0 : count !== 1) {
            throw new Error(`${file} has changed, this is not in it once: ${from}`);
          }
          contents = contents.replace(from, to);
        }
        patched.add(file);
        return { contents, loader: "js" };
      });
    }
  },
};

// ------------------------------------------------------------------ build --

function bundle(name, polyfills, { minify = false } = {}) {
  const entry = src("entries", `${name}.js`);
  const imports = [...polyfills, entry].map((file) => `import ${JSON.stringify(slash(file))};`);
  return esbuild.build({
    stdin: { contents: imports.join("\n"), resolveDir: root, sourcefile: `${name}-entry.js` },
    outfile: path.join(dist, `${name}.js`),
    bundle: true,
    write: false,
    metafile: true,
    absWorkingDir: root,
    platform: "node",
    target: "node12.20",
    format: "cjs",
    loader: { ".pem": "text", ".html": "text" },
    // Names stay: they are in error messages.
    minifyWhitespace: minify,
    minifySyntax: minify,
    legalComments: "external",
    define: { "import.meta.url": "__bundleUrl" },
    banner: {
      js: '#!/usr/bin/env node\nconst __bundleUrl = require("url").pathToFileURL(__filename).href;',
    },
    plugins: [plugin],
    logLevel: "warning",
    logOverride: { "require-resolve-not-external": "silent" },
  });
}

/** scan()'s findings as `name -> lines`, without the lists it keeps apart. */
function missing(code, name) {
  const found = scan(code, FEATURES);
  const allow = SERVERS[name].allow ?? {};
  const used = new Map([...found.globals, ...found.members, ...found.methods, ...found.modules]);
  if (/\bnew \w*Error\w*\([^;]*?\{\s*cause\b/.test(code) && /\.cause\b/.test(code)) used.set("error cause", []);
  for (const allowed of Object.keys(allow)) used.delete(allowed);
  return { used, dynamic: found.dynamic, regexps: found.regexps };
}

const provided = new Map(POLYFILLS);
const licensed = new Map();
const legalComments = new Set();
const wanted = process.argv.slice(2);
const unknown = wanted.filter((name) => !(name in SERVERS));
if (unknown.length > 0) throw new Error(`No such server: ${unknown.join(", ")}`);

const outputs = new Map();
let failed = false;

for (const name of wanted.length > 0 ? wanted : Object.keys(SERVERS)) {
  const bare = await bundle(name, []);
  const { used } = missing(bare.outputFiles.find((file) => file.path.endsWith(".js")).text, name);
  const polyfills = [...new Set(POLYFILLS.filter(([what, files]) => files && used.has(what)).flatMap(([, files]) => files))];

  const full = await bundle(name, polyfills);
  const code = full.outputFiles.find((file) => file.path.endsWith(".js")).text;
  const problems = [];
  const after = missing(code, name);
  for (const [what, lines] of after.used) {
    const files = provided.get(what);
    if (files && files.every((file) => polyfills.includes(file))) continue;
    problems.push(`uses ${what}, which Node.js ${NODE12.version} lacks (line ${lines.slice(0, 5).join(", ")})`);
  }
  if (after.dynamic.length > 0) {
    problems.push(`requires computed module names (line ${after.dynamic.join(", ")})`);
  }
  if (/\bcreateRequire\)?\(/.test(code)) problems.push("requires modules with createRequire(), which are not in the bundle then");
  for (const regexp of after.regexps) problems.push(`has a regular expression for a newer Node.js (line ${regexp})`);

  if (process.env.KEEP_UNMINIFIED) writeFileSync(path.join(process.env.KEEP_UNMINIFIED, `${name}.js`), code);
  const result = await bundle(name, polyfills, { minify: true });
  for (const { path: id, external } of Object.values(result.metafile.outputs).flatMap((entry) => entry.imports)) {
    if (external && !(id in NODE12.builtins)) problems.push(`requires "${id}", which is not a builtin of Node.js ${NODE12.version}`);
  }

  for (const file of result.outputFiles) {
    if (file.path.endsWith(".LEGAL.txt")) {
      legalComments.add(file.text.replace(/^Bundled license information:\s*/, "").trim());
    } else {
      outputs.set(file.path, file.contents);
    }
  }
  for (const input of Object.keys(result.metafile.inputs)) {
    const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(slash(input));
    if (match) {
      if (!licensed.has(match[1])) licensed.set(match[1], new Set());
      licensed.get(match[1]).add(name);
    }
  }
  const size = result.outputFiles.find((file) => file.path.endsWith(".js")).contents.length;
  console.log(`dist/${name}.js  ${(size / 1024).toFixed(0)} KiB`);
  console.log(`  polyfills: ${polyfills.map((file) => path.basename(file, ".js")).join(", ") || "none"}`);
  for (const problem of problems) {
    failed = true;
    console.error(`  ERROR: ${problem}`);
  }
}

if (wanted.length === 0) {
  for (const file of Object.keys(PATCHES).filter((file) => !patched.has(file))) {
    failed = true;
    console.error(`ERROR: ${file} is not in any bundle, though PATCHES changes it`);
  }
}
if (failed) process.exit(1);

// Only now, so that a failed build leaves the last good one alone.
if (wanted.length === 0) {
  rmSync(dist, { recursive: true, force: true });
  outputs.set(path.join(dist, "THIRD-PARTY-NOTICES.txt"), notices({ root, packages: licensed, comments: legalComments }));
}
mkdirSync(dist, { recursive: true });
for (const [file, contents] of outputs) writeFileSync(file, contents);
