// An MCP client over stdio that is strict about the server: only JSON-RPC on
// stdout, no warnings on stderr, an orderly end.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

/** What a test must not inherit: proxies, Node.js options, keys. */
const UNWANTED = /^(https?_proxy|all_proxy|no_proxy|node_.*|ssl_cert_.*|serper_api_key|fetch_.*|ssh_.*|mcp_.*)$/i;

export const cleanEnvironment = (extra = {}) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !UNWANTED.test(name))),
  ...extra,
});

/** Of Node.js, about a promise nobody handles or something deprecated. */
const WARNING = /\w*(Warning|Rejection\w*): |^\(node:\d+\)|^\s+at .+:\d+:\d+\)?$/m;

export class Client {
  constructor(command, args, { env, cwd } = {}) {
    this.pending = new Map();
    this.notifications = [];
    this.problems = [];
    this.nextId = 1;
    /** The shells used last, see runCommand. */
    this.shells = new Map();
    this.stderr = "";
    this.rest = "";
    this.child = spawn(command, args, { env: cleanEnvironment(env), cwd, stdio: "pipe", windowsHide: true });
    this.exited = new Promise((resolve) => {
      this.child.once("error", (error) => {
        this.problems.push(`could not be started: ${error.message}`);
        resolve({ code: undefined });
      });
      this.child.once("close", (code, signal) => resolve({ code, signal }));
    });
    this.exited.then(({ code, signal }) => {
      for (const { reject } of this.pending.values()) {
        reject(new Error(`The server ended (${signal || code}) without an answer. stderr: ${this.stderr}`));
      }
    });
    this.child.stdin.on("error", () => {});
    this.child.stderr.setEncoding("utf8").on("data", (text) => (this.stderr += text));
    this.child.stdout.setEncoding("utf8").on("data", (text) => {
      const lines = (this.rest + text).split("\n");
      this.rest = lines.pop();
      for (const line of lines) this.receive(line);
    });
  }

  receive(line) {
    let message;
    try {
      message = JSON.parse(line);
      assert.equal(message.jsonrpc, "2.0");
      assert.ok("method" in message || "result" in message || "error" in message);
    } catch {
      this.problems.push(`wrote something else than JSON-RPC to stdout: ${line.slice(0, 200)}`);
      return;
    }
    if (message.method === undefined) {
      const waiting = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (waiting) waiting.resolve(message);
      else this.problems.push(`answered a request that was not made: ${line.slice(0, 200)}`);
    } else if (message.id === undefined) {
      this.notifications.push(message);
    } else {
      this.problems.push(`made a request the client does not support: ${line.slice(0, 200)}`);
    }
  }

  send(message) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  /** The whole answer, { result } or { error }. */
  async exchange(method, params = {}, timeoutMs = 60_000) {
    if (method === "tools/call" && params.name === "ssh_exec") return this.runCommand(params, timeoutMs);
    const id = this.nextId++;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        timer = setTimeout(() => reject(new Error(`No answer to ${method} in ${timeoutMs} ms. stderr: ${this.stderr}`)), timeoutMs);
        this.send({ id, method, params });
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  /**
   * `ssh_exec` is no tool of the server. It runs a command as a model does that works with one
   * shell at a time on each computer, and opens another one once that has ended. Then the output
   * starts with `[new shell]`, if the shell is one that stays for the next command.
   */
  async runCommand({ arguments: { target, ...args }, _meta }, timeoutMs) {
    const { progressToken, ...rest } = _meta || {};
    const use = (name, args, _meta = rest) => this.exchange("tools/call", { name, arguments: args, _meta }, timeoutMs);
    const key = JSON.stringify([rest, target]);
    const open = this.shells.has(key) ? (await use("ssh_QueryShells", {})).result.content[0].text : "";
    let isNew = false;
    if (!open.includes(`[Shell ${this.shells.get(key)} `)) {
      const opened = await use("ssh_NewShell", { target });
      const [, handle] = /^Shell (\d+) is open\.$/.exec(opened.result && opened.result.content[0].text) || [];
      if (!handle) return opened;
      this.shells.set(key, Number(handle));
      const { tools } = await this.request("tools/list");
      isNew = !tools.find(({ name }) => name === "ssh_RunCommand").description.includes("A shell takes one command and ends with it");
    }
    const answer = await use("ssh_RunCommand", { shell: this.shells.get(key), ...args }, _meta);
    if (isNew && answer.result) answer.result.content[0].text = `[new shell]\n${answer.result.content[0].text}`;
    return answer;
  }

  async request(method, params, timeoutMs) {
    const { result, error } = await this.exchange(method, params, timeoutMs);
    assert.equal(error, undefined, `${method}: ${JSON.stringify(error)}`);
    return result;
  }

  async initialize(protocolVersion = "2025-06-18") {
    const result = await this.request("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "smoke-test", version: "1.0.0" },
    });
    assert.equal(result.protocolVersion, protocolVersion);
    this.send({ method: "notifications/initialized" });
    return result;
  }

  /** The text of a tool's result, which has to be a success. */
  async call(name, args) {
    const { content, isError } = await this.request("tools/call", { name, arguments: args });
    const text = content.map((block) => block.text).join("\n");
    assert.ok(!isError, `${name} failed: ${text}`);
    return text;
  }

  /** The text of a tool's error. */
  async callError(name, args) {
    const { result, error } = await this.exchange("tools/call", { name, arguments: args });
    if (error) return error.message;
    const text = result.content.map((block) => block.text).join("\n");
    assert.ok(result.isError, `${name} should have failed: ${text}`);
    return text;
  }

  /** Ends the server's input, after which it has to end by itself, cleanly. */
  async close({ code = 0 } = {}) {
    this.child.stdin.end();
    const timer = setTimeout(() => {
      this.problems.push("did not end when its input did");
      this.child.kill("SIGKILL");
    }, 10_000);
    const exit = await this.exited;
    clearTimeout(timer);
    if (this.rest) this.problems.push(`left something else than JSON-RPC on stdout: ${this.rest.slice(0, 200)}`);
    if (WARNING.test(this.stderr)) this.problems.push(`warned on stderr: ${this.stderr}`);
    if (exit.code !== code && this.problems.length === 0) {
      this.problems.push(`ended with ${exit.signal || exit.code}, not ${code}. stderr: ${this.stderr}`);
    }
    assert.deepEqual(this.problems, []);
  }

  kill() {
    this.child.kill("SIGKILL");
    return this.exited;
  }
}
