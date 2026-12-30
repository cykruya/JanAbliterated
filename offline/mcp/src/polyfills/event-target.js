// Event and EventTarget (globals since Node.js 15).
import { Event, EventTarget } from "event-target-shim";

if (typeof globalThis.EventTarget !== "function") {
  Object.assign(globalThis, { Event, EventTarget });
}
