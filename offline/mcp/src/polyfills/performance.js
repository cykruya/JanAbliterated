// The `performance` global (Node.js 16).
import { performance } from "perf_hooks";

if (typeof globalThis.performance === "undefined") {
  Object.defineProperty(globalThis, "performance", { value: performance, configurable: true, writable: true });
}
