// AbortController and AbortSignal with reasons, timeout() and any() (globals
// since Node.js 15, complete since 20.3).
import "./event-target.js";

const { Event, EventTarget } = globalThis;

if (typeof globalThis.AbortController !== "function") {
  const internal = Symbol("internal");
  const state = new WeakMap();

  const domError = (name, code, message) => {
    const error = new Error(message);
    Object.defineProperty(error, "name", { value: name, configurable: true, writable: true });
    Object.defineProperty(error, "code", { value: code, configurable: true, writable: true });
    return error;
  };
  const abortError = () => domError("AbortError", 20, "This operation was aborted");

  class Signal extends EventTarget {
    constructor(key) {
      if (key !== internal) throw new TypeError("Illegal constructor");
      super();
      state.set(this, { aborted: false, reason: undefined, onabort: null });
      super.addEventListener("abort", (event) => {
        const { onabort } = state.get(this);
        if (typeof onabort === "function") onabort.call(this, event);
      });
    }
    get aborted() {
      return state.get(this).aborted;
    }
    get reason() {
      return state.get(this).reason;
    }
    get onabort() {
      return state.get(this).onabort;
    }
    set onabort(value) {
      state.get(this).onabort = value;
    }
    throwIfAborted() {
      if (this.aborted) throw this.reason;
    }
    get [Symbol.toStringTag]() {
      return "AbortSignal";
    }
    static abort(reason) {
      const signal = new Signal(internal);
      abort(signal, reason);
      return signal;
    }
    static timeout(milliseconds) {
      const signal = new Signal(internal);
      setTimeout(
        () => abort(signal, domError("TimeoutError", 23, "The operation was aborted due to timeout")),
        milliseconds,
      ).unref();
      return signal;
    }
    static any(signals) {
      const all = [...signals];
      const signal = new Signal(internal);
      const aborted = all.find((source) => source.aborted);
      if (aborted) {
        abort(signal, aborted.reason);
        return signal;
      }
      const onAbort = (event) => {
        for (const source of all) source.removeEventListener("abort", onAbort);
        abort(signal, event.target.reason);
      };
      for (const source of all) source.addEventListener("abort", onAbort);
      return signal;
    }
  }

  const abort = (signal, reason) => {
    const current = state.get(signal);
    if (current.aborted) return;
    current.aborted = true;
    current.reason = reason === undefined ? abortError() : reason;
    signal.dispatchEvent(new Event("abort"));
  };

  class Controller {
    constructor() {
      Object.defineProperty(this, "signal", { value: new Signal(internal), enumerable: true });
    }
    abort(reason) {
      abort(this.signal, reason);
    }
    get [Symbol.toStringTag]() {
      return "AbortController";
    }
  }

  // Libraries recognise a signal by its constructor's name (node-fetch does).
  Object.defineProperty(Signal, "name", { value: "AbortSignal" });
  Object.defineProperty(Controller, "name", { value: "AbortController" });
  globalThis.AbortSignal = Signal;
  globalThis.AbortController = Controller;
}
