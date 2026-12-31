// The shell on the other computer, kept by a small program there: ssh-bridge, whose source
// says what goes back and forth (offline/bridge/bridge.c). It is put into the folder of the
// app in the user's own folder, and stays there for the next time.
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { shellQuote } from "ssh-remote-mcp/dist/config/target.js";
import { Channel, missing, Remote } from "./remote.js";
import { limits } from "./settings.js";

/** A message: a letter, the length of each part, and the parts as they are, each with a 0 after it. */
function message(what, ...parts) {
  const all = parts.map((part) => Buffer.from(part));
  const end = Buffer.alloc(1);
  return Buffer.concat([Buffer.from(`${[what, ...all.map(({ length }) => length)].join(" ")}\n`), ...[].concat(...all.map((part) => [part, end]))]);
}

/** Those that may run on the computer of the connection, the likeliest first. */
async function candidates(conn) {
  if (conn.environment.platform === "windows") return ["windows.exe"];
  const { stdout } = await conn.client.run("uname -s; uname -m", { timeoutSeconds: limits.whileConnecting(20) });
  const [system, processor = ""] = stdout.toString().trim().toLowerCase().split(/\s+/);
  const known = [
    [/^(x86_64|amd64)$/, "x86_64", "i386"],
    [/^(i[3-6]86|x86|i86pc)$/, "i386"],
    [/^(aarch64|arm64)/, "aarch64", "arm"],
    [/^arm/, "arm"],
    [/^mips/, "mips", "mipsel"],
    [/^riscv64$/, "riscv64"],
  ].find(([is]) => is.test(processor));
  return known ? known.slice(1).map((name) => `${system}-${name}`) : [];
}

/** `{ name, bytes }`, the name with what is in it, so that another version is another file. */
function load(which) {
  const file = path.join(process.env.SSH_REMOTE_MCP_BRIDGES || __dirname, `ssh-bridge-${which}`);
  if (!fs.existsSync(file)) return undefined;
  const bytes = fs.readFileSync(file);
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  return { name: `ssh-bridge-${hash}${path.extname(which)}`, bytes };
}

/** The places for it, each with the ways to start it from there and one to put it there. */
const onWindows = ({ name, bytes }, conn) => {
  const parts = ["AppData", "Local", "JanAbliterated"];
  const { home } = conn.environment;
  return [
    {
      // It costs less to look than to try them all.
      looksFirst: true,
      starts: [
        // What starts a command is cmd, PowerShell or bash, and there is no path that all of them take. As a rule, it does so in the folder of the user.
        `${parts.join("\\\\")}\\\\${name}`,
        `"%USERPROFILE%\\${parts.join("\\")}\\${name}"`,
        `& "$env:USERPROFILE\\${parts.join("\\")}\\${name}"`,
        `./${parts.join("/")}/${name}`,
      ],
      put: () =>
        conn.client
          .withSftp(async (sftp) => {
            const ask = (what, ...given) => new Promise((resolve, reject) => sftp[what](...given, (error, result) => (error ? reject(error) : resolve(result))));
            let folder = home ? `/${home.replace(/\\/g, "/")}/` : "";
            const place = `${folder}${parts.join("/")}/${name}`;
            const isThere = await ask("stat", place).then(({ size }) => size === bytes.length, () => false);
            if (isThere) return;
            for (const part of parts) {
              folder += `${part}/`;
              // It may be there, which not every server says in the same way.
              await ask("mkdir", folder.slice(0, -1)).catch(() => {});
            }
            // What an earlier version has left there, unless it still runs.
            for (const { filename } of await ask("readdir", folder)) if (/ssh-bridge-/.test(filename)) await ask("unlink", folder + filename).catch(() => {});
            const arriving = `${folder}${Date.now()}-${name}`;
            await ask("writeFile", arriving, bytes);
            await ask("rename", arriving, place);
          })
          .catch(async (error) => {
            // Without SFTP, the way that writes other files there.
            if (!home || !conn.adapter || conn.adapter.hasPowerShell === false) throw error;
            const place = [home, ...parts, name].join("\\");
            if ((await conn.adapter.stat(place)).size !== bytes.length) await conn.adapter.writeFileAtomic(place, bytes, { overwrite: true });
          }),
    },
  ];
};
const onUnix = ({ name, bytes }, conn) =>
  // There are computers where nothing runs that is in the user's folder. Everybody can write to the other place, so what is there has to be the user's own.
  ['"${XDG_DATA_HOME:-$HOME/.local/share}/JanAbliterated"', '"${TMPDIR:-/tmp}/jan-ssh-$(id -u)"'].map((folder) => ({
    starts: [`exec sh -c ${shellQuote(`d=${folder}; [ -O "$d" ] && exec "$d/${name}"`)}`],
    put: async () => {
      // Not every one of these has SFTP.
      const script = `umask 077; d=${folder}; mkdir -p "$d" && [ -O "$d" ] && cat > "$d/$$" && chmod 700 "$d/$$" && rm -f "$d"/ssh-bridge-* && mv -f "$d/$$" "$d/${name}"`;
      const { exitCode, stderr } = await conn.client.run(`exec sh -c ${shellQuote(script)}`, { input: bytes, timeoutSeconds: limits.fileSeconds(60) });
      if (exitCode) throw new Error(stderr.toString().trim() || "it could not be copied there");
    },
  }));

const HINT = "If it cannot run there, the user can choose another way under Settings > MCP Servers > ssh > Connection.";

/** Starts one there, and gives its channel. */
async function open(conn) {
  const placesOf = conn.environment.platform === "windows" ? onWindows : onUnix;
  let noise = [];
  const start = async (commands) => {
    noise = [];
    for (const command of commands) {
      const channel = new Channel(conn, command);
      const said = await channel.next("hello");
      if (said) {
        conn.janBridge = command;
        return { channel, files: said[1] };
      }
      channel.abort();
      if (channel.error) throw channel.error;
      noise.push(channel.noise.trim());
    }
    return undefined;
  };
  // Where it has been found before, it still is.
  const before = conn.janBridge && (await start([conn.janBridge]));
  if (before) return before;
  const names = await candidates(conn);
  const files = names.map(load).filter(Boolean);
  const why = new Set();
  for (const file of files) {
    for (const { looksFirst, starts, put } of placesOf(file, conn)) {
      const there = !looksFirst && (await start(starts));
      if (there) return there;
      // It may run all the same.
      await put().catch((error) => why.add(error.message));
      const now = await start(starts);
      if (now) return now;
      for (const text of noise) if (text) why.add(text);
    }
  }
  if (files.length === 0) why.add("there is none for its processor");
  throw new Error(`The program that keeps a shell on that computer, ssh-bridge, cannot be used: ${[...why].join("; ") || "it does not start"}. ${HINT}`);
}

export class Bridge extends Remote {
  async open() {
    const { channel, files } = await open(this.conn);
    this.use(channel);
    this.files = files;
    return this;
  }

  tell(...what) {
    this.channel.send(message(...what));
  }

  /** The values of these environment variables there. */
  async environment(names) {
    for (const name of names) this.tell("Q", name);
    const values = [];
    for (const name of names) values.push([name, (await this.channel.heard("value"))[1]]);
    return Object.fromEntries(values);
  }

  async start({ program, parameters, folder }) {
    if (!program) throw missing();
    this.tell("S", program, parameters.replace(/\s*\r?\n\s*/g, " "), folder);
    const [word, why] = await this.channel.heard("ready", "missing", "failed");
    if (word === "missing") throw missing(program);
    if (word === "failed") throw new Error(`The shell does not start on that computer: ${why}`);
  }

  write({ lines, files }) {
    for (const { name, text } of files) this.tell("F", name, text);
    this.tell("I", lines);
  }
  remove(files) {
    for (const { name } of files) this.tell("D", name);
  }
  endInput() {
    this.tell("E");
  }
  /** Presses Ctrl+C, with the answer at hand to what the shell may ask then. */
  interrupt(answer) {
    this.tell("C", ...(answer ? [answer.name, answer.text] : []));
  }
  leave() {
    this.channel.send();
  }
  /** Ends the shell now, with all it has started. */
  async kill() {
    this.tell("K");
    await this.close();
  }
}
