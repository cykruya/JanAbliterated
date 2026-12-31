// "jan/progress", an extension of MCP: the client asks with this request how far a call
// is that it no longer waits for. A command answers with what it has printed since the
// last time, which is not in its result then, a transfer with how much has gone through.
// Without being asked, a call only says that it has ended.
import { StringDecoder } from "string_decoder";
import { said } from "./said.js";
import { output } from "./settings.js";

const PROGRESS = "jan/progress";

/** What a command prints, from the last time on: the beginning and the end of it, if it is too much. */
export class Printed {
  constructor(most) {
    this.first = Math.ceil(most / 2);
    this.last = most - this.first;
    this.decoder = new StringDecoder("utf8");
    this.clear();
  }
  clear() {
    this.head = [];
    this.headBytes = 0;
    this.tail = [];
    this.tailBytes = 0;
    this.left = 0;
  }
  add(data) {
    const kept = data.slice(0, this.first - this.headBytes);
    if (kept.length > 0) this.head.push(kept);
    this.headBytes += kept.length;
    if (kept.length === data.length) return;
    this.tail.push(data.slice(kept.length));
    this.tailBytes += data.length - kept.length;
    while (this.tailBytes - this.tail[0].length >= this.last) this.drop(this.tail.shift().length);
  }
  drop(bytes) {
    this.tailBytes -= bytes;
    this.left += bytes;
  }
  /** What there is, but for the first bytes of a character of which the rest is to come. */
  take(isLast) {
    let tail = Buffer.concat(this.tail);
    if (this.left > 0 || tail.length > this.last) {
      let from = Math.max(tail.length - this.last, 0);
      while ((tail[from] & 0xc0) === 0x80) from++;
      this.drop(from);
      tail = tail.slice(from);
    }
    let text = this.decoder.write(Buffer.concat(this.head));
    if (this.left > 0) text += `${this.decoder.end()}\n${said("leftOut", { BYTES: this.left })}\n`;
    text += this.decoder.write(tail) + (isLast ? this.decoder.end() : "");
    this.clear();
    return output(text);
  }
}

class Call {
  constructor() {
    this.hasTold = false;
    /** Whether the client has asked how far this is, so it no longer waits for it. */
    this.isLeft = false;
    this.leaving = [];
  }

  /** Has `tell` called as soon as the client no longer waits for this. */
  onLeft(tell) {
    if (this.isLeft) tell();
    else this.leaving.push(tell);
  }

  /** What is to get everything a command prints, of which no more than `most` bytes are kept. */
  watch(most) {
    this.printed = new Printed(most);
    return (data) => this.printed.add(data);
  }

  /** The result of a command that has ended: what it has printed, without what has been told of it before. */
  untold() {
    this.progress = { progress: 1, total: 1 };
    const text = this.printed.take(true).trimEnd();
    return text || (this.hasTold ? "" : said("noOutput"));
  }

  /** What a command has printed that nobody has been told of. */
  news() {
    const text = this.printed ? this.printed.take(false) : "";
    if (text) this.hasTold = true;
    return text;
  }

  soFar() {
    this.isLeft = true;
    for (const tell of this.leaving.splice(0)) tell();
    const message = this.news();
    return { ...this.progress, ...(message ? { message } : {}) };
  }

  /** What the call has to say at its end, or undefined. */
  end(result) {
    if (!result.isError) return this.progress;
    // Such as one that has taken too long.
    const rest = this.printed ? this.printed.take(true).trimEnd() : "";
    if (rest) result.content.push({ type: "text", text: rest });
    return this.progress || this.printed ? { progress: 1, ...this.progress, message: "Failed" } : undefined;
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
