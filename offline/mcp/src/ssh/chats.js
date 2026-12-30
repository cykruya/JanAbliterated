// What each conversation has for itself: its connections with their shells, and its
// background jobs. Jan says which conversation a call is from, and when one is over
// ("jan/chat", an extension of MCP). For a client that does not, there is only one, which
// ends with this server.
import { AsyncLocalStorage } from "async_hooks";
import { closeShells } from "./session.js";

const CHAT = "jan/chat";
const CLOSED = "jan/chat/closed";

const chats = new Map();
const calling = new AsyncLocalStorage();
let make;

const chat = (id) => {
  if (!chats.has(id)) chats.set(id, make());
  return chats.get(id);
};

/** The conversation of the call this runs for: `{ pool, jobs, last }`, with the target it has used last. */
export const here = () => calling.getStore() || chat(undefined);

/** Whatever is used as one of these is that of the conversation. */
export function perChat(ConnectionPool, BackgroundJobManager, options = {}) {
  /** Nothing closes a connection without the shells there, and the commands that run in them. */
  class Pool extends ConnectionPool {
    async evictSpecificEntry(key, entry, isForced) {
      if (isForced && this.entries.get(key) === entry) await closeShells(entry);
      return super.evictSpecificEntry(key, entry, isForced);
    }
  }
  let { policyStore } = options;
  make = () => {
    const pool = new Pool({ ...options, policyStore });
    policyStore = pool.policyStore;
    return { pool, jobs: new BackgroundJobManager(), last: undefined };
  };
  const part = (name) =>
    new Proxy({}, {
      get(_, key) {
        const whole = here()[name];
        return typeof whole[key] === "function" ? whole[key].bind(whole) : whole[key];
      },
    });
  return { pool: part("pool"), bgManager: part("jobs") };
}

async function close(id) {
  const closed = chats.get(id);
  chats.delete(id);
  if (closed) await closed.pool.dispose();
}

export const closeAll = () => Promise.all([...chats.keys()].map(close));

/** Lets `server` keep the conversations apart. `z` is its zod. */
export function offerChats(server, z) {
  server.server.registerCapabilities({ experimental: { [CHAT]: {} } });
  const closed = z.object({ method: z.literal(CLOSED), params: z.object({ id: z.string() }) });
  server.server.setNotificationHandler(closed, ({ params }) => close(params.id));
  const add = server.registerTool.bind(server);
  server.registerTool = (name, config, handle) =>
    add(name, config, (args, extra) => {
      const { id } = (extra._meta || {})[CHAT] || {};
      return calling.run(chat(id), () => handle(args, extra));
    });
  return server;
}
