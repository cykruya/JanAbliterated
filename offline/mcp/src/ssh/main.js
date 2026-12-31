// The program: as in ssh-remote-mcp, but for the settings page, whose changes hold at once.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createSshMcpServer, SERVER_NAME } from "ssh-remote-mcp/dist/server.js";
import { closeAll, renewAll } from "./chats.js";
import { PREFIX } from "./said.js";
import { servePage } from "./settings-page.js";

const wire = new StdioServerTransport();
/** What answers now: the server with the settings as they are, and its end of the wire. */
let now;
/** Those that were there before. A command they were asked for may still run. */
const earlier = [];

async function connect() {
  const end = { start: async () => {}, send: (message) => wire.send(message), close: async () => {} };
  now = { ...createSshMcpServer(), end };
  await now.server.connect(end);
}

/** What says where to connect, and as whom. */
const ACCESS = /_(MODEL_DECIDES|HOST|USER|PASSWORD|PASSPHRASE|NEW_COMPUTERS)$/;

/** Goes on as if started with these settings: the tools depend on them, and so do new connections. */
async function use(changes) {
  // A text that is empty is left out, and one that is not there is as it comes. So it is with the folders not to search. Anything else is the same then.
  const isAsItComes = (name) => process.env[name] === undefined && (name.startsWith(PREFIX) || name === "SSH_REMOTE_MCP_SEARCH_SKIPS");
  const isNew = (name, value) => (value === null ? name in process.env : typeof value === "string" && (isAsItComes(name) || (process.env[name] || "") !== value));
  const env = Object.fromEntries(Object.entries(changes).filter(([name, value]) => /^SSH_REMOTE_MCP_[A-Z0-9_]+$/.test(name) && isNew(name, value)));
  if (Object.keys(env).length === 0) return;
  for (const [name, value] of Object.entries(env)) {
    if (value === null) delete process.env[name];
    else process.env[name] = value;
  }
  (Object.keys(env).some((name) => ACCESS.test(name)) ? closeAll : renewAll)().catch(() => {});
  earlier.push(now.end);
  await connect();
  // Jan keeps them, and has them in the environment the next time.
  await wire.send({ jsonrpc: "2.0", method: "jan/settings-changed", params: { env } });
  await wire.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
}

let isLeaving = false;
async function leave() {
  if (isLeaving) return;
  isLeaving = true;
  try {
    await now.dispose();
  } catch (error) {
    process.stderr.write(`[${SERVER_NAME}] error during shutdown: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.exit(0);
}

async function main() {
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, leave);
  process.stdin.on("close", leave);
  await servePage(use);
  await connect();
  wire.onmessage = (message, ...more) => {
    if (message.method === "notifications/cancelled") for (const end of earlier) end.onmessage(message, ...more);
    now.end.onmessage(message, ...more);
  };
  wire.onerror = (error) => now.end.onerror && now.end.onerror(error);
  await wire.start();
}
main().catch((error) => {
  process.stderr.write(`[${SERVER_NAME}] fatal startup error: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  process.exit(1);
});
