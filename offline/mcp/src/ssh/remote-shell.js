// The three ways to have a shell on the other computer.
import { Bridge } from "./bridge.js";
import { setting } from "./settings.js";
import { OneTerminal, TwoChannels } from "./without-bridge.js";

/** SSH_REMOTE_MCP_CONNECTION. */
const WAYS = { bridge: Bridge, "two-channels": TwoChannels, terminal: OneTerminal };

/** A shell on the computer of the connection that has yet to be told its program. */
export const openShell = (conn) => new (WAYS[setting("CONNECTION")] || Bridge)(conn).open();

/** The values of these environment variables on the computer of the connection, by their names in capitals. */
export async function environmentOf(conn, names, remote) {
  const known = conn.janEnvironment || (conn.janEnvironment = {});
  const unknown = names.filter((name) => known[name.toUpperCase()] === undefined);
  if (unknown.length > 0) {
    const asked = remote || (await openShell(conn));
    const values = await asked.environment(unknown);
    if (!remote) asked.close();
    for (const name of unknown) known[name.toUpperCase()] = values[name] || "";
  }
  return known;
}
