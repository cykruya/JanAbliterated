// Simplifies pages in worker threads: it takes seconds for a large page, and
// a page made for it could take for ever, or all the memory there is. Every
// page has a deadline and a memory limit, and only so many are worked on at
// once.
import { isMainThread, parentPort, Worker, workerData } from "worker_threads";
import { ToolError } from "./errors.js";
import { FAILED, simplify } from "./simplify.js";

const DEADLINE_MS = 60000;
/** The most of that for Readability, so that time is left to do without it. */
const READABILITY_MS = 30000;
const MEMORY_LIMIT_MB = 2048;
const WORKER = "mcp-fetch-extraction";

/** Whether this is a worker, in which case it has done its work. */
export function runWorker() {
  if (isMainThread || !workerData || workerData.role !== WORKER) return false;
  parentPort.postMessage(simplify(workerData.html, workerData));
  return true;
}

const log = (message) => process.stderr.write(`fetch: ${message}\n`);

/** simplify() in a worker, or undefined when it failed or took too long. */
function extract(html, readability, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, {
      workerData: { role: WORKER, html, readability },
      resourceLimits: { maxOldGenerationSizeMb: MEMORY_LIMIT_MB },
      // This process' own are for the protocol.
      stdin: false,
      stdout: true,
      stderr: true,
    });
    const finish = (settle, value) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", cancel);
      worker.terminate();
      settle(value);
    };
    const cancel = () => finish(reject, new Error("cancelled"));
    const fail = (message) => {
      log(message);
      finish(resolve, undefined);
    };
    const timer = setTimeout(() => fail(`simplifying the page took more than ${timeoutMs} ms`), timeoutMs);
    worker.once("message", (markdown) => finish(resolve, markdown));
    worker.once("error", (error) => fail(`simplifying the page failed: ${error.message}`));
    worker.once("exit", () => finish(resolve, undefined));
    if (signal && signal.aborted) cancel();
    else if (signal) signal.addEventListener("abort", cancel);
  });
}

export class Extractor {
  constructor({ readability, maxExtractions }) {
    this.readability = readability;
    this.free = maxExtractions;
    this.queue = [];
  }

  /** Waits for a slot; false when there was none in time. */
  acquire(signal) {
    if (this.free > 0) {
      this.free--;
      return true;
    }
    return new Promise((resolve) => {
      const settle = (granted) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", giveUp);
        this.queue = this.queue.filter((other) => other !== settle);
        resolve(granted);
      };
      const giveUp = () => settle(false);
      const timer = setTimeout(giveUp, DEADLINE_MS);
      if (signal) signal.addEventListener("abort", giveUp);
      this.queue.push(settle);
    });
  }

  release() {
    if (this.queue.length > 0) this.queue[0](true);
    else this.free++;
  }

  /** The Markdown for the page at `url`. */
  async simplify(url, html, signal) {
    const deadline = Date.now() + DEADLINE_MS;
    if (!(await this.acquire(signal))) {
      throw new ToolError(
        `Failed to fetch ${url}: the server is busy simplifying other pages and none finished within ` +
          `${DEADLINE_MS / 1000} s; try again later`,
      );
    }
    try {
      let markdown;
      if (this.readability) {
        markdown = await extract(html, true, Math.min(READABILITY_MS, (deadline - Date.now()) / 2), signal);
        if (markdown === undefined) log("converting the whole page instead");
      }
      if (markdown === undefined) markdown = await extract(html, false, deadline - Date.now(), signal);
      return markdown === undefined ? FAILED : markdown;
    } finally {
      this.release();
    }
  }
}
