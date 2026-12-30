// readline/promises (Node.js 17), as far as the servers use it: question().
const readline = require("readline");

exports.createInterface = (options) => {
  const lines = readline.createInterface(options);
  return {
    question: (query) => new Promise((resolve) => lines.question(query, resolve)),
    close: () => lines.close(),
  };
};
