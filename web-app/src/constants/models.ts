/**
 * Model-related constants
 */

/**
 * The one llama.cpp slot Jan pins, and the thread identities that share it.
 *
 * Chats and background tasks send `id_slot: 0` plus a
 * `thread_id`. Jan reserves no slot of its own, so the emitted "Parallel
 * Sequences" count is exactly what the user configured (llama.cpp's own default
 * when unset). What keeps them from destroying each other's KV cache is
 * not a slot each but the engine's per-`thread_id` slot-cache park/restore
 * (`engine/http.rs`'s `SlotHint`): a claim by a different identity saves the
 * outgoing thread's prefix before overwriting it, and restores it on return.
 *
 * Slot 0 specifically, and a fixed index rather than one derived from the
 * sequence count, because upstream *wraps* an out-of-range `id_slot` instead of
 * rejecting it (`get_slot_by_id`: `id_slot = id_slot % slots.size()`) -- so any
 * pin above 0 silently lands back here whenever the resolved count disagrees.
 * Slot 0 is the only index guaranteed to exist.
 *
 * A `thread_id` is required for the park to happen at all: a request without one
 * yields no `SlotHint`, so it overwrites whatever the slot held with no save.
 * That is why background work has an identity of its own instead of no field.
 */
export const CHAT_SLOT_ID = 0

/** Thread identity for background work (title generation) sharing slot 0. */
export const BACKGROUND_THREAD_ID = 'background'
