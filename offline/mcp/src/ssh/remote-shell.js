// The three ways to have a shell on the other computer.
import { Bridge } from "./bridge.js";
import { OneTerminal, TwoChannels } from "./without-bridge.js";

const WAYS = { bridge: Bridge, "two-channels": TwoChannels, terminal: OneTerminal };
const wayOf = (conn) => new (WAYS[conn.janForm.connection.trim()] || Bridge)(conn);

/** A shell on the computer of the connection that has yet to be told its program. */
export const openShell = (conn) => wayOf(conn).open();

/** The values of these environment variables on the computer of the connection, by their names in capitals. */
export async function environmentOf(conn, names, remote = wayOf(conn)) {
  const known = conn.janEnvironment || (conn.janEnvironment = {});
  const unknown = names.filter((name) => known[name.toUpperCase()] === undefined);
  if (unknown.length > 0) {
    const values = await remote.environment(unknown);
    for (const name of unknown) known[name.toUpperCase()] = values[name] || "";
  }
  return known;
}
