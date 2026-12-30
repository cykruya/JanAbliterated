// fs.rm, fs.rmSync and fs.promises.rm (Node.js 14.14).
import fs from "fs";

const missingIsFine = (error, options) => {
  if (!(options && options.force) || error.code !== "ENOENT") throw error;
};
const isDirectory = (path) =>
  Object.assign(new Error(`Path is a directory: rm returned EISDIR (is a directory) ${path}`), {
    code: "ERR_FS_EISDIR",
  });

if (!fs.rmSync) {
  fs.rmSync = (path, options) => {
    try {
      if (!fs.lstatSync(path).isDirectory()) fs.unlinkSync(path);
      else if (options && options.recursive) fs.rmdirSync(path, { recursive: true });
      else throw isDirectory(path);
    } catch (error) {
      missingIsFine(error, options);
    }
  };
}
if (!fs.promises.rm) {
  fs.promises.rm = async (path, options) => {
    try {
      if (!(await fs.promises.lstat(path)).isDirectory()) await fs.promises.unlink(path);
      else if (options && options.recursive) await fs.promises.rmdir(path, { recursive: true });
      else throw isDirectory(path);
    } catch (error) {
      missingIsFine(error, options);
    }
  };
}
if (!fs.rm) {
  fs.rm = (path, options, callback) => {
    const done = typeof options === "function" ? options : callback;
    fs.promises.rm(path, typeof options === "function" ? {} : options).then(() => done(null), done);
  };
}
