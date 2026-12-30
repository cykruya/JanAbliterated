// Pages are simplified in worker threads running this same file. They need
// nothing of the server.
if (!require("../fetch/extraction.js").runWorker()) require("../fetch/server.js").main();
