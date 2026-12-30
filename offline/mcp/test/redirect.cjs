// Loaded with `node -r` before a bundle: connections to *.serper.dev and
// site.test go to 127.0.0.1 instead, to the port in SMOKE_REDIRECT_PORT. All
// else, TLS and its certificate check above all, is left as it is.
"use strict";
const net = require("net");

const port = Number(process.env.SMOKE_REDIRECT_PORT);
const { connect } = net.Socket.prototype;

function redirect(options) {
  if (!options || !/(^|\.)serper\.dev$|^site\.test$/.test(options.host)) return options;
  return Object.assign({}, options, { host: "127.0.0.1", port, lookup: undefined });
}

net.Socket.prototype.connect = function (...args) {
  // Either (options, callback), or both in the array net.connect() makes.
  if (Array.isArray(args[0])) args[0][0] = redirect(args[0][0]);
  else args[0] = redirect(args[0]);
  return connect.apply(this, args);
};
