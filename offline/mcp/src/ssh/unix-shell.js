// The shell on a computer without Windows. The channel it is started through is its input,
// too, and what else there is to do goes through others: files, and Ctrl+C.
import { shellQuote } from "ssh-remote-mcp/dist/config/target.js";
import { LEAVE, Remote, within } from "./remote.js";
import { limits } from "./settings.js";
import { PIPE } from "./terminal.js";

/** Kills with `signal` what the shell runs: its process group, or all that has come of the process `root`. */
const signalTree = (signal, group, root) =>
  group
    ? `kill -s ${signal} -- -${group}`
    : `kill -s ${signal} $(ps -e -o pid= -o ppid= | awk -v r=${root} '{p[$1]=$2} END{for(k in p){c=k;h=0;while((c in p)&&c!=r&&c!=1&&h<1000){c=p[c];h++} if(c==r&&k!=r) print k}}')`;

const start = (token) => `
say() { printf '%s %s\\n' ${token} "$*" >&2; }
jan_folder="\${TMPDIR:-/tmp}/jan-ssh-${token}"
umask_before=$(umask); umask 077
mkdir "$jan_folder" || exit 1
umask "$umask_before"
trap : INT
group=$(ps -o pgid= -p $$ 2>/dev/null | tr -d ' ')
[ "$group" = "$$" ] || group=
say hello "$$ $group $jan_folder"
IFS= read -r line && eval "$line"
code=$?
rm -rf "$jan_folder"
say exit "$code"
exit "$code"
`;

class OnUnix extends Remote {
  async open() {
    const script = shellQuote(start(this.token));
    // With a process group of its own, everything in it can be told of Ctrl+C.
    super.open(`jan_start=${script}; if setsid -w true >/dev/null 2>&1; then exec setsid -w sh -c "$jan_start"; else exec sh -c "$jan_start"; fi`);
    const [root, group, ...files] = (await this.heard("hello")).split(" ");
    Object.assign(this, { root, group, files: files.join(" ") });
    return this;
  }

  /** Does something next to the shell. */
  aside(command, options) {
    return this.conn.client.run(`exec sh -c ${shellQuote(command)}`, { captureOutput: false, controlPriority: true, timeoutSeconds: limits.whileConnecting(15), ...options });
  }

  async start({ program, parameters, folder }) {
    if (!program) throw new Error("No shell is set under Settings > MCP Servers > ssh.");
    const missing = `The shell the user has set for SSH, ${program}, is not on that computer.`;
    const input = parameters.includes(PIPE) ? "3<&0 </dev/null " : "";
    const rest = parameters.split(PIPE).join("3").replace(/\s*\r?\n\s*/g, " ");
    const line = `cd ${shellQuote(folder)}; if command -v ${shellQuote(program)} >/dev/null; then say ready; ${shellQuote(program)} ${rest} ${input}2>&1; else say ready ${shellQuote(missing)}; (exit 127); fi`;
    this.channel.send((to) => (to.write(`${line}\n`), to));
    const failed = await this.heard("ready");
    if (failed) throw new Error(failed);
  }

  file(name, text) {
    return this.aside(`cat > ${shellQuote(`${this.files}/${name}`)}`, { input: text });
  }

  write({ lines, files }) {
    this.channel.send(async (to) => {
      for (const { name, text } of files) await this.file(name, text);
      to.write(lines);
      return to;
    });
  }

  remove(files) {
    if (files.length > 0 && !this.hasEnded) this.aside(`rm -f ${files.map(({ name }) => shellQuote(`${this.files}/${name}`)).join(" ")}`).catch(() => {});
  }

  endInput() {
    this.channel.send((to) => (to.end(), to));
  }
  leave() {
    this.endInput();
  }

  async interrupt(answer) {
    try {
      if (answer) await this.file(answer.name, answer.text);
      await this.aside(signalTree("INT", this.group, this.root));
    } catch (error) {
      // It may have ended by itself.
    }
  }

  /** Ends the shell now, with all it has started. */
  async kill() {
    const { channel } = this;
    channel.hasEnded = true;
    if (this.root && !channel.isClosed) await within(LEAVE, this.aside(`${signalTree("KILL", this.group, this.root)}; rm -rf ${shellQuote(this.files)}`).catch(() => {}));
    channel.abort();
  }
}

export const openOnUnix = (conn) => new OnUnix(conn).open();

export async function environmentOnUnix(conn, names) {
  const known = names.filter((name) => /^[a-z_]\w*$/i.test(name));
  const script = known.map((name) => `printf '%s\\n' "$(printf %s "$${name}" | od -An -v -tx1 | tr -d ' \\n')"`).join("\n");
  const { stdout } = await conn.client.run(`exec sh -c ${shellQuote(script)}`, { timeoutSeconds: limits.whileConnecting(20) });
  const values = stdout.toString().split("\n");
  return Object.fromEntries(known.map((name, n) => [name, Buffer.from(values[n], "hex").toString()]));
}
