// The program: as in ssh-remote-mcp, but for the settings page, whose changes hold at once.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createSshMcpServer, SERVER_NAME } from "ssh-remote-mcp/dist/server.js";
import { closeAll } from "./chats.js";
import { PREFIX } from "./said.js";
import { servePage } from "./settings-page.js";

const wire = new StdioServerTransport();
/** What answers now: the server with the settings as they are, and its end of the wire. */
let now;

async function connect() {
  const end = { start: async () => {}, send: (message) => wire.send(message), close: async () => {} };
  now = { ...createSshMcpServer(), end };
  await now.server.connect(end);
}

/** Goes on as if started with these settings: the tools depend on them, and so do the connections. */
async function use(changes) {
  // A text that is empty is left out, and one that is not there is as it comes. Anything else is the same then.
  const isNew = (name, value) => (value === null ? name in process.env : typeof value === "string" && (process.env[name] === undefined && !name.startsWith(PREFIX) ? "" : process.env[name]) !== value);
  const env = Object.fromEntries(Object.entries(changes).filter(([name, value]) => /^SSH_REMOTE_MCP_[A-Z_]+$/.test(name) && isNew(name, value)));
  if (Object.keys(env).length === 0) return;
  for (const [name, value] of Object.entries(env)) {
    if (value === null) delete process.env[name];
    else process.env[name] = value;
  }
  closeAll().catch(() => {});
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
  // What an earlier version of the form has called otherwise.
  for (const [name, value] of Object.entries(process.env)) {
    if (/^SSH_REMOTE_MCP_/.test(name)) process.env[name] = value.replace(/\$\(EMPTYFILE\)/gi, () => "$(TERMINATERESPONSE)");
  }
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, leave);
  process.stdin.on("close", leave);
  await servePage(use);
  await connect();
  wire.onmessage = (...message) => now.end.onmessage(...message);
  wire.onerror = (error) => now.end.onerror && now.end.onerror(error);
  await wire.start();
}
main().catch((error) => {
  process.stderr.write(`[${SERVER_NAME}] fatal startup error: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  process.exit(1);
});
