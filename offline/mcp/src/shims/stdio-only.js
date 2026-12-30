// Stands in for the Streamable HTTP side of the servers. Jan starts them over
// stdio, and that side needs web streams and a server library for Node.js 20.
const unavailable = () => {
  throw new Error("This build of the server only speaks MCP over stdio");
};

// server-filesystem and server-sequential-thinking: dist/http.js
export const httpEndpoint = unavailable;
export const startHttpServer = unavailable;
// serper-search-scrape-mcp-server: build/http.js
export const MCP_PATH = "/mcp";
export const createHttpApp = unavailable;
// @modelcontextprotocol/node
export const hostHeaderValidation = unavailable;
export const localhostHostValidation = unavailable;
export const localhostOriginValidation = unavailable;
export const originValidation = unavailable;
export const toNodeHandler = unavailable;
