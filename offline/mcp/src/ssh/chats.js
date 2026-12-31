// What each conversation has for itself: its connections with their shells. Jan says which conversation a call is from, and when one is over
// ("jan/chat", an extension of MCP). For a client that does not, there is only one, which
// ends with this server.
import { AsyncLocalStorage } from "async_hooks";
import { deleteFolders } from "./chat-folder.js";
import { opening, settle } from "./connection.js";
import { closeShells } from "./session.js";

const CHAT = "jan/chat";
const CLOSED = "jan/chat/closed";

const chats = new Map();
const calling = new AsyncLocalStorage();
let make;

const chat = (id) => {
  if (!chats.has(id)) chats.set(id, { ...make(), id });
  return chats.get(id);
};

/** The conversation of the call this runs for: `{ id, pool, last }`, with the target it has used last. */
export const here = () => calling.getStore() || chat(undefined);

/** Whatever is used as one of these is that of the conversation. */
export function perChat(ConnectionPool, options = {}) {
  /** Nothing closes a connection without the shells there, and the commands that run in them. */
  class Pool extends ConnectionPool {
    /** One is only there once it is known how to talk to the computer. */
    async openEntry(key, parsed, ...rest) {
      const conn = await opening.run(parsed.raw, () => super.openEntry(key, parsed, ...rest));
      try {
        await settle(conn);
      } catch (error) {
        await conn.client.dispose().catch(() => {});
        throw error;
      }
      return conn;
    }
    async evictSpecificEntry(key, entry, isForced) {
      if (isForced && this.entries.get(key) === entry) await closeShells(entry);
      return super.evictSpecificEntry(key, entry, isForced);
    }
  }
  let { policyStore } = options;
  make = () => {
    const pool = new Pool({ ...options, policyStore, selectAdapter: async () => ({}) });
    policyStore = pool.policyStore;
    return { pool, last: undefined };
  };
  return new Proxy({}, {
    get(_, key) {
      const { pool } = here();
      return typeof pool[key] === "function" ? pool[key].bind(pool) : pool[key];
    },
  });
}

/** Closes everything. Its folders stay, unless it `isOver`. */
async function close(id, isOver) {
  const closed = chats.get(id);
  chats.delete(id);
  const conns = closed ? [...closed.pool.entries.values()] : [];
  if (isOver) {
    await Promise.all(conns.map(closeShells));
    await deleteFolders(id, conns);
  }
  if (closed) await closed.pool.dispose();
}

export const closeAll = () => Promise.all([...chats.keys()].map((id) => close(id)));

/** Lets `server` keep the conversations apart. `z` is its zod. */
export function offerChats(server, z) {
  server.server.registerCapabilities({ experimental: { [CHAT]: {} } });
  const closed = z.object({ method: z.literal(CLOSED), params: z.object({ id: z.string() }) });
  server.server.setNotificationHandler(closed, ({ params }) => close(params.id, true));
  const add = server.registerTool.bind(server);
  server.registerTool = (name, config, handle) =>
    add(name, config, (args, extra) => {
      const { id } = (extra._meta || {})[CHAT] || {};
      return calling.run(chat(id), () => handle(args, extra));
    });
  return server;
}
