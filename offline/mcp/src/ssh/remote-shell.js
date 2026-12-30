import { environmentOnUnix, openOnUnix } from "./unix-shell.js";
import { environmentOnWindows, openOnWindows } from "./windows-shell.js";

/** A shell on the computer of the connection that has yet to be told its program. */
export const openShell = (conn) => (conn.environment.platform === "windows" ? openOnWindows(conn) : openOnUnix(conn));

/** The values of these environment variables on the computer of the connection, by their names in capitals. */
export async function environmentOf(conn, names) {
  const known = conn.janEnvironment || (conn.janEnvironment = {});
  const missing = names.filter((name) => known[name.toUpperCase()] === undefined);
  if (missing.length > 0) {
    const values = await (conn.environment.platform === "windows" ? environmentOnWindows : environmentOnUnix)(conn, missing);
    for (const name of missing) known[name.toUpperCase()] = values[name] || "";
  }
  return known;
}
