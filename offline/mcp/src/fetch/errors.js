import { repr } from "./text.js";

/** A failure the server foresees: reported to the model as the tool's result. */
export class ToolError extends Error {}

/**
 * What went wrong with a request. `type` is the exception httpx, the original
 * server's HTTP client, has for it, since that name is part of the message.
 */
export class HttpError extends Error {
  constructor(type, message = "") {
    super(message);
    this.type = type;
  }

  get isTimeout() {
    return this.type.endsWith("Timeout");
  }

  toString() {
    return `${this.type}(${repr(this.message)})`;
  }
}
