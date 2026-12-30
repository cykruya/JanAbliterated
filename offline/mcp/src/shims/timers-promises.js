// timers/promises (Node.js 15): setTimeout() is all the servers import.
exports.setTimeout = (delay, value, options) =>
  new Promise((resolve, reject) => {
    const signal = options && options.signal;
    const aborted = () => {
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      error.code = "ABORT_ERR";
      error.cause = signal.reason;
      return error;
    };
    if (signal && signal.aborted) {
      reject(aborted());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(value);
    }, delay);
    if (options && options.ref === false) timer.unref();
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
