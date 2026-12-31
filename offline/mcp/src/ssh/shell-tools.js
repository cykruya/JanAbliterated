// The tools with which the model opens shells on other computers and runs commands in them. They
// are those of Jan's own shell, see src-tauri/plugins/tauri-plugin-agent-tools/src/tools/schema.rs.
import { here } from "./chats.js";
import { said } from "./said.js";
import { killShell, lookAtShell, listShells, newShell, runInShell, shellWith } from "./session.js";
import { limits, onlyTarget } from "./settings.js";
import { syntax } from "./terminal.js";
import { withNote } from "../lib/said.js";

/** Lets `server` offer them. The rest is what server.js has for its own tools: `z` is its zod. */
export function offerShells(server, { z, pool, runTool, attachConnection, okText, targetText }) {
  const shell = z.coerce.number().int().describe("The handle of the shell");
  const annotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const looks = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  const add = (name, config, summary, handle) => server.registerTool(name, config, (args, extra) => runTool(name, args.target, summary(args), (ctx) => handle(args, extra, ctx)));
  const none = () => ({});

  add(
    "ssh_NewShell",
    {
      title: "Open a Shell",
      description:
        "Open a shell on the remote computer and get its handle, a number. The other tools for shells take that handle to say which one they are for. There can be several at the same time, up to what the user allows: open another one whenever that is of use, for example while the first is at a command that takes long. Each has a connection of its own, and nothing one of them sets is there in another. A shell stays open until it ends itself, for example with `exit`, so end those you no longer need.",
      inputSchema: { target: z.string().min(1).describe(targetText) },
      annotations,
    },
    none,
    async ({ target }, extra, ctx) => {
      const conn = await pool.acquire({ target });
      attachConnection(ctx, conn);
      pool.assertWritable(conn, "ssh_NewShell");
      return okText(said("shellOpened", { SHELL: await newShell(pool, conn) }));
    },
  );

  add(
    "ssh_RunCommand",
    {
      title: "Run a Command in a Shell",
      description: withNote("Run a command in an open shell on the remote computer, and get what it prints. A shell runs one command at a time: another one waits until those before it have ended.", syntax(onlyTarget())),
      inputSchema: {
        shell,
        command: z.string().min(1).describe("Command to run in the remote shell"),
        timeout_seconds: z.number().min(1).max(limits.mostCommandSeconds).optional().describe(limits.commandText),
        max_output_bytes: z
          .number()
          .int()
          .min(1024)
          .max(limits.mostOutputBytes)
          .optional()
          .default(limits.outputBytes)
          .describe(`Bytes of the output to keep, half of them from its beginning and half from its end (default: ${limits.outputBytes})`),
      },
      annotations,
    },
    ({ command, timeout_seconds }) => ({ command, timeout_seconds }),
    async (args, { call, signal }, ctx) => {
      const { conn, target } = shellWith(args.shell);
      ctx.target = here().last = target;
      pool.assertWritable(conn, "ssh_RunCommand");
      await runInShell(args.shell, args.command, { output: call.watch(args.max_output_bytes), call, seconds: args.timeout_seconds || limits.commandSeconds, signal });
      return okText(call.untold());
    },
  );

  add(
    "ssh_QueryShells",
    { title: "List the Shells", description: "List the handles of the shells that are open on remote computers in this conversation, and what each of them is at.", inputSchema: {}, annotations: looks },
    none,
    async () => okText(listShells()),
  );

  add(
    "ssh_QueryShellStatus",
    {
      title: "Look at a Shell",
      description: "See what a shell on a remote computer has printed since you have last seen its output, and whether it is still at a command.",
      inputSchema: { shell, wait_seconds: z.number().min(0).optional().default(0).describe("Seconds to wait for the command to end (default: 0, which is only a look)") },
      annotations: looks,
    },
    none,
    async ({ shell, wait_seconds: seconds }, { signal }) => okText(await lookAtShell(shell, { seconds, signal })),
  );

  add(
    "ssh_InterruptShell",
    {
      title: "Press Ctrl+C in a Shell",
      description: "Press Ctrl+C in a shell on a remote computer, to stop the command it is at. What that has done so far stays done, and the shell stays open. If other commands wait there, it goes on with the next one.",
      inputSchema: { shell, wait_seconds: z.number().min(0).optional().default(limits.interruptSeconds).describe(`Seconds to wait for the command to end (default: ${limits.interruptSeconds})`) },
      annotations,
    },
    none,
    async ({ shell, wait_seconds: seconds }, { signal }) => okText(await lookAtShell(shell, { isStopped: true, seconds, signal })),
  );

  add(
    "ssh_KillShell",
    {
      title: "Kill a Shell",
      description:
        "End a shell on a remote computer by force, for one that reacts neither to Ctrl+C nor to `exit`. The command it is at ends with it, and so does everything that was started in it. Commands that wait there are not run. Try ssh_InterruptShell first: a program that is killed cannot save or clean up anything.",
      inputSchema: { shell },
      annotations,
    },
    none,
    async ({ shell }) => okText(await killShell(shell)),
  );
}
