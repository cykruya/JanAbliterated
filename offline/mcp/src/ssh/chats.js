// What each conversation has for itself: its connections and its shells. Jan says which conversation a call is from, and when one is over
// ("jan/chat", an extension of MCP). For a client that does not, there is only one, which
// ends with this server.
import { AsyncLocalStorage } from "async_hooks";
import { parseSshTarget } from "ssh-remote-mcp/dist/config/target.js";
import { deleteFolders } from "./chat-folder.js";
import { opening, settle } from "./connection.js";
import { closeRefused, closeShells, isUsed } from "./session.js";

const CHAT = "jan/chat";
const CLOSED = "jan/chat/closed";

const chats = new Map();
const calling = new AsyncLocalStorage();
let make;

const chat = (id) => {
  if (!chats.has(id)) chats.set(id, Object.assign(make(), { id }));
  return chats.get(id);
};

/** What of it has a value. */
const definedOf = (all = {}) => Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined));

/** The conversation of the call this runs for: `{ id, pool, shells, last }`, with the target it has used last. */
export const here = () => calling.getStore() || chat(undefined);

/** Whatever is used as one of these is that of the conversation. */
export function perChat(ConnectionPool, options = {}) {
  /** Its connections are for the files. The shells have others. */
  class Pool extends ConnectionPool {
    /** One is only there once it is known how to talk to the computer. */
    async openEntry(key, parsed, ...rest) {
      const conn = await opening.run(parsed.raw, () => super.openEntry(key, parsed, ...rest));
      conn.janPool = this;
      try {
        await settle(conn);
      } catch (error) {
        await conn.client.dispose().catch(() => {});
        throw error;
      }
      return conn;
    }
    /** Another connection to the same computer, for a shell, or for the ssh-bridge that stays there. */
    async another({ key, parsed, janForm }) {
      const { raw: alias, username = "", host, port = 22 } = parsed;
      const policy = this.policyStore.getHostPolicy({ alias, username, host, port });
      const { transport, shell, sshConfig } = { ...policy, ...definedOf(this.targetOverrides.get(key)) };
      const { client } = await opening.run(alias, () => super.openEntry(key, parsed, policy, transport, shell, sshConfig));
      client.options.janForm = janForm;
      return client;
    }
    /** Whoever closes one that still works means the computer, with the shells there. */
    async evictSpecificEntry(key, entry, isForced) {
      const isMeant = isForced && this.entries.get(key) === entry && entry.client.isConnected();
      if (isMeant) await closeShells(this.chat, key);
      return super.evictSpecificEntry(key, entry, isForced);
    }
    /** One counts as used as long as a shell there is. */
    async evictIdle() {
      for (const [key, entry] of this.entries) if (isUsed(this.chat, key, this.effectiveIdleTimeoutMs)) entry.lastUsedAt = Date.now();
      return super.evictIdle();
    }
    // The one for the files may have been lost before, or the shells are there without it.
    async disconnectTarget(target) {
      const shells = await closeShells(this.chat, this.buildPoolKey(parseSshTarget(target)));
      return shells + (await super.disconnectTarget(target));
    }
    async disconnectAll() {
      const shells = await closeShells(this.chat);
      return shells + (await super.disconnectAll());
    }
  }
  let { policyStore } = options;
  make = () => {
    const pool = new Pool({ ...options, policyStore, selectAdapter: async () => ({}) });
    policyStore = pool.policyStore;
    const chat = { pool, shells: new Map(), lastHandle: 0, last: undefined };
    pool.chat = chat;
    return chat;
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
    if (closed) await closeShells(closed);
    await deleteFolders(id, conns);
  }
  if (closed) await closed.pool.dispose();
}

export const closeAll = () => Promise.all([...chats.keys()].map((id) => close(id)));

/** To be called when the settings have changed: the shells that are open stay as they are, but whatever comes next is as the settings are now. */
export const renewAll = () =>
  Promise.all(
    [...chats.values()].map(async (chat) => {
      for (const [key, entry] of chat.pool.entries) await chat.pool.evictSpecificEntry(key, entry, false);
      await closeRefused(chat);
    }),
  );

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
