// stream/promises (Node.js 15).
const { promisify } = require("util");
const { finished, pipeline } = require("stream");

const pipe = promisify(pipeline);

exports.finished = promisify(finished);
/** The last of `streams` may be an async function that reads the one before it. */
exports.pipeline = async (...streams) => {
  const last = streams[streams.length - 1];
  if (typeof last !== "function") return pipe(...streams);
  if (streams.length !== 2) throw new TypeError("This pipeline() takes a function after one stream only");
  return last(streams[0]);
};
