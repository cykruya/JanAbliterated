// What is known of a computer once there is a connection to it: the form that says how it is
// talked to, see cases.js.
import { AsyncLocalStorage } from "async_hooks";
import { letGo } from "./bridge.js";
import { allCases, caseFor, FIELDS, otherwise, Paths, presets } from "./cases.js";
import { SftpFiles } from "./files.js";
import { said } from "./said.js";
import { tryShell } from "./session.js";
import { limits } from "./settings.js";

/** The forms the model has filled in, by target. In memory only. */
const chosen = new Map();

/** The target there is a connection made to, not those on the way there. */
export const opening = new AsyncLocalStorage();

/** Whether there is to be no connection to a computer with this address. */
export const isRefused = (identity) => otherwise() === "refuse" && !caseFor(identity);

/** To be called with what an address comes to, before there is a connection. */
export function admit(identity) {
  if (opening.getStore() !== identity.alias || !isRefused(identity)) return;
  throw Object.assign(new Error(said("noCase")), { noFallback: true });
}

/** What the address of a connection has come to. */
export const identityOf = ({ client, parsed }) => {
  const { username, host, port } = (client.resolvedIdentities || []).slice(-1)[0] || parsed;
  return { alias: parsed.raw, username, host, port };
};

/** Where SFTP begins, as it says so. */
const beginning = (conn) =>
  conn.client.withSftp(
    (sftp) =>
      new Promise((resolve, reject) => {
        const seconds = limits.whileConnecting(20);
        const timer = setTimeout(() => reject(new Error(`SFTP does not answer within ${seconds}s`)), seconds * 1000);
        sftp.realpath(".", (error, name) => (clearTimeout(timer), error ? reject(error) : resolve(name)));
      }),
  );

/** From now on, the computer is as this form says. */
async function use(conn, form) {
  const paths = new Paths(form);
  conn.janForm = form;
  // sftp.js knows of nothing else.
  conn.client.options.janForm = form;
  conn.adapter = new SftpFiles(conn.client, paths);
  conn.environment = { platform: paths, home: "" };
  try {
    const name = await beginning(conn);
    const home = paths.fromSftp(name);
    if (paths.isWhole(home)) conn.environment.home = paths.home = home;
    else conn.janProblem = `SFTP begins in ${JSON.stringify(name)}, which is no whole path as the settings have it`;
  } catch (error) {
    if (error.isLost || !conn.client.isConnected()) throw error;
    // It may do without files.
    conn.janProblem = `SFTP cannot be used: ${error.message}`;
  }
}

/** Takes back what trying a form has left there, and here. */
async function forget(conn) {
  await letGo(conn.client);
  // Only what this has made itself: the conversation may have had its folder there for long.
  await conn.adapter.takeBack().catch(() => {});
  for (const name of ["janForm", "janProblem", "janFolder", "janKeep", "janBridge", "janEnvironment"]) delete conn[name];
}

/** Finds out how to talk to the computer of a new connection. */
export async function settle(conn) {
  const own = caseFor(identityOf(conn));
  const { raw } = conn.parsed;
  if (own) {
    if (chosen.delete(raw)) throw new Error(said("hasCase"));
    return use(conn, own.form);
  }
  if (isRefused(identityOf(conn))) throw new Error(said("noCase"));
  if (otherwise() === "model") {
    conn.environment = {};
    return chosen.has(raw) ? use(conn, chosen.get(raw)) : undefined;
  }
  const problems = [];
  conn.janIsTried = true;
  for (const { name, form } of allCases().filter(({ isTried }) => isTried)) {
    try {
      await use(conn, form);
      await tryShell(conn);
      conn.janIsTried = false;
      if (conn.janKeep) conn.janKeep();
      return undefined;
    } catch (error) {
      if (error.isLost || !conn.client.isConnected()) throw error;
      problems.push(`${name}: ${error.message.replace(/\s+/g, " ").trim().slice(0, 600)}`);
      await forget(conn);
    }
  }
  throw new Error(said("noneWorks", { PROBLEMS: problems.join("\n") || "none is set to be tried" }));
}

/** To be called before a tool does anything there. */
export function ready(conn) {
  if (!conn.janForm) throw new Error(said("undecided"));
}

// ----------------------------------------------- the model fills in the form --

const names = () => [...new Set([...allCases(), ...presets].map(({ name }) => name))];

/** What there is to choose from. */
const CHOICES = { lineEnd: "lf, crlf, cr", breakEvent: "ctrl-c, ctrl-break, keys", connection: "bridge, two-channels, terminal" };

/** What the model can fill in: the fields as the settings page explains them. `z` is its zod. */
export const settingsFor = (z, texts) =>
  z
    .object({
      like: z.string().optional().describe(`Take all of these from one that is known, and give only those that are different. By name: ${names().join("; ")}`),
      ...Object.fromEntries(Object.keys(FIELDS).map((field) => [field, z.string().optional().describe(texts[`${field}Desc`] + (CHOICES[field] ? ` One of: ${CHOICES[field]}.` : ""))])),
    })
    .optional()
    .describe("How to talk to a computer the user has no settings for. Find out what it is with ssh_probe first.");

/** The form of the model for a computer. */
export function choose(target, { like, ...given }) {
  const base = like === undefined ? undefined : [...allCases(), ...presets].find(({ name }) => name.toLowerCase() === like.trim().toLowerCase());
  if (like !== undefined && !base) throw new Error(`There is none that is called ${JSON.stringify(like)}. There are: ${names().join("; ")}`);
  // The files of this computer are not for the model to send.
  if (/[\\/~]/.test(given.bridgeFiles || "")) throw new Error("bridgeFiles can only be names of the files that come with this server.");
  const form = base ? base.form : Object.fromEntries(Object.keys(FIELDS).map((field) => [field, ""]));
  chosen.set(target, { ...form, ...given });
}

/** Runs a command as the SSH server does it, on a computer nothing is known of yet. */
export async function probe(conn, command, signal) {
  const { exitCode, stdout, stderr } = await conn.client.run(command, { timeoutSeconds: limits.whileConnecting(30), maxOutputBytes: limits.outputBytes, signal });
  return [stdout.toString(), stderr.length > 0 && `stderr:\n${stderr}`, `Exit code: ${exitCode}`].filter(Boolean).join("\n");
}

/** What ssh_connect says of it. */
export async function known(conn) {
  if (conn.janForm) {
    // Whether it is still there.
    await beginning(conn).catch((error) => {
      if (error.isLost || !conn.client.isConnected()) throw error;
    });
    return { instructions: conn.janForm.instructions, sftpProblem: conn.janProblem };
  }
  return { note: said("undecided"), sftpBeginsIn: await beginning(conn).catch(({ message }) => `SFTP cannot be used: ${message}`) };
}
