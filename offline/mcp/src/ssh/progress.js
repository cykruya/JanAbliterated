// "jan/progress", an extension of MCP: the client asks with this request how far a call
// is that it no longer waits for. A command answers with what it has printed since the
// last time, which is not in its result then, a transfer with how much has gone through.
// Without being asked, a call only says that it has ended.
import { StringDecoder } from "string_decoder";
import { output } from "./settings.js";

const PROGRESS = "jan/progress";

/** One of the two streams a command prints to, from the last time on. */
class Stream {
  constructor(name, most) {
    this.name = name;
    this.most = most;
    this.decoder = new StringDecoder("utf8");
    this.clear();
  }
  clear() {
    this.chunks = [];
    this.bytes = 0;
    this.isCut = false;
  }
  add(data) {
    const kept = data.slice(0, this.most - this.bytes);
    if (kept.length < data.length) this.isCut = true;
    if (kept.length > 0) this.chunks.push(kept);
    this.bytes += kept.length;
  }
  /** What there is, but for the first bytes of a character of which the rest is to come. */
  take(isLast) {
    const text = this.decoder.write(Buffer.concat(this.chunks)) + (isLast || this.isCut ? this.decoder.end() : "");
    const taken = { name: this.name, text, isCut: this.isCut };
    this.clear();
    return taken;
  }
}

/** As in the result of ssh_exec. */
const printed = (streams) =>
  streams
    .filter(({ text }) => text)
    .map(({ name, text, isCut }) => `--- ${name}${isCut ? " (TRUNCATED)" : ""} ---\n${output(text)}`)
    .join("\n");

class Call {
  constructor() {
    this.streams = [];
    this.hasTold = false;
  }

  /** What to have a command run with. */
  watch(most) {
    const [stdout, stderr] = (this.streams = ["STDOUT", "STDERR"].map((name) => new Stream(name, most)));
    return { onStdout: (data) => stdout.add(data), onStderr: (data) => stderr.add(data) };
  }

  /** The result of a command, without what has been told of it before. */
  untold(result) {
    this.progress = { progress: 1, total: 1, message: `ExitCode: ${result.exitCode === null ? "signal" : result.exitCode}` };
    if (!this.hasTold) return result;
    const [stdout, stderr] = this.streams.map((stream) => stream.take(true));
    return { ...result, stdout: stdout.text, stdoutTruncated: stdout.isCut, stderr: stderr.text, stderrTruncated: stderr.isCut };
  }

  soFar() {
    const message = printed(this.streams.map((stream) => stream.take(false)));
    if (message) this.hasTold = true;
    return { ...this.progress, ...(message ? { message } : {}) };
  }

  /** What the call has to say at its end, or undefined. */
  end(result) {
    if (!result.isError) return this.progress;
    // Such as one that has taken too long.
    const rest = printed(this.streams.map((stream) => stream.take(true)));
    if (rest) result.content.push({ type: "text", text: rest });
    return this.progress || this.streams.length > 0 ? { progress: 1, ...this.progress, message: "Failed" } : undefined;
  }
}

/** The calls that are running, by the token for their progress. */
const calls = new Map();

/** Lets `server` answer the request, and gives each of its tools `extra.call`. `z` is its zod. */
export function offerProgress(server, z) {
  server.server.registerCapabilities({ experimental: { [PROGRESS]: {} } });
  const request = z.object({ method: z.literal(PROGRESS), params: z.object({ progressToken: z.union([z.string(), z.number()]) }) });
  server.server.setRequestHandler(request, ({ params }) => (calls.has(params.progressToken) ? calls.get(params.progressToken).soFar() : {}));
  const add = server.registerTool.bind(server);
  server.registerTool = (name, config, handle) =>
    add(name, config, async (args, extra) => {
      const { progressToken } = extra._meta || {};
      const call = new Call();
      if (progressToken !== undefined) calls.set(progressToken, call);
      try {
        const result = await handle(args, { ...extra, call });
        const end = call.end(result);
        if (end && progressToken !== undefined) {
          // The client may be gone.
          await extra.sendNotification({ method: "notifications/progress", params: { ...end, progressToken } }).catch(() => {});
        }
        return result;
      } finally {
        calls.delete(progressToken);
      }
    });
  return server;
}
