// zod asks whether a value is `instanceof File`. Nothing here needs one, and
// constructing one is an error.
if (typeof globalThis.File === "undefined") {
  globalThis.File = class File {
    constructor() {
      throw new Error("File is not available in this bundle");
    }
  };
}
