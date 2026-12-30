/**
 * W3C-compliant SSE event-type filtering for OpenAI-compatible streams.
 *
 * The Vercel AI SDK's `parseJsonEventStream` destructures only the `data:`
 * field of each SSE event and discards the `event:` type, then validates every
 * payload against the `chat.completion.chunk` schema. Servers that interleave
 * custom named events (e.g. `event: hermes.tool.progress`) therefore trip a
 * fatal "Type validation failed" and the whole stream aborts.
 *
 * Per the SSE spec an event's type defaults to "message"; a client with no
 * handler for other types must ignore them. This filter drops every frame
 * whose event type is not the default before the SDK ever parses it.
 */

const FRAME_SEPARATOR = /\r\n\r\n|\n\n|\r\r/

/** Returns the frame's SSE event type, defaulting to "message". */
function eventTypeOf(frame: string): string {
  let type = 'message'
  for (const line of frame.split(/\r\n|\n|\r/)) {
    if (!line.startsWith('event:')) continue
    let value = line.slice('event:'.length)
    if (value.startsWith(' ')) value = value.slice(1)
    // An empty event field dispatches as "message" per spec.
    type = value === '' ? 'message' : value
  }
  return type
}

const isDefaultEvent = (frame: string): boolean =>
  eventTypeOf(frame) === 'message'

type ContentHolder = { content?: unknown; reasoning_content?: unknown }

function partsText(parts: unknown[]): { text: string; thinking: string } {
  let text = ''
  let thinking = ''
  for (const part of parts) {
    if (typeof part === 'string') text += part
    if (!part || typeof part !== 'object') continue
    const p = part as { type?: string; text?: unknown; thinking?: unknown }
    if (p.type === 'thinking') {
      thinking += Array.isArray(p.thinking)
        ? partsText(p.thinking).text
        : String(p.thinking ?? '')
    } else if (typeof p.text === 'string') {
      text += p.text
    }
  }
  return { text, thinking }
}

/**
 * Some OpenAI-compatible servers answer with `content` as an array of typed
 * parts (thinking + text) where the SDK's schema wants a string. Rewrites such
 * a payload in place; returns whether it changed anything.
 */
function flattenContentParts(payload: unknown): boolean {
  const choices = (payload as { choices?: unknown } | null)?.choices
  if (!Array.isArray(choices)) return false
  let changed = false
  for (const choice of choices) {
    for (const holder of [choice?.delta, choice?.message] as (
      | ContentHolder
      | undefined
    )[]) {
      if (!holder || !Array.isArray(holder.content)) continue
      const { text, thinking } = partsText(holder.content)
      holder.content = text
      if (thinking && !holder.reasoning_content)
        holder.reasoning_content = thinking
      changed = true
    }
  }
  return changed
}

const PART_ARRAY = /"content"\s*:\s*\[/

function flattenContentPartsInText(json: string): string {
  if (!PART_ARRAY.test(json)) return json
  try {
    const payload = JSON.parse(json)
    return flattenContentParts(payload) ? JSON.stringify(payload) : json
  } catch {
    return json
  }
}

const normalizeFrame = (frame: string): string =>
  PART_ARRAY.test(frame)
    ? frame.replace(
        /^(data: ?)(.*)$/gm,
        (_, prefix: string, json: string) =>
          prefix + flattenContentPartsInText(json)
      )
    : frame

/** The non-streaming counterpart of what the event filter does to a stream. */
export async function flattenContentPartsInJson(
  res: Response
): Promise<Response> {
  const text = await res.text()
  return new Response(flattenContentPartsInText(text), {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  })
}

/**
 * Stateful, chunk-boundary-safe filter over the raw SSE text. Feed decoded
 * string chunks to `process()`; call `flush()` once at stream end to emit any
 * trailing frame that never received a terminating blank line.
 */
export class SseEventTypeFilter {
  private buffer = ''

  process(chunk: string): string {
    this.buffer += chunk
    let out = ''
    for (;;) {
      const match = FRAME_SEPARATOR.exec(this.buffer)
      if (!match) break
      const end = match.index + match[0].length
      const frame = this.buffer.slice(0, end)
      this.buffer = this.buffer.slice(end)
      if (isDefaultEvent(frame)) out += normalizeFrame(frame)
    }
    return out
  }

  flush(): string {
    if (!this.buffer) return ''
    const frame = this.buffer
    this.buffer = ''
    return isDefaultEvent(frame) ? normalizeFrame(frame) : ''
  }
}

/**
 * Wraps an SSE byte stream, dropping any non-default (named) event frames and
 * flattening typed content parts in the rest.
 */
export function filterDefaultSseEvents(
  body: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> {
  const filter = new SseEventTypeFilter()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const emit = (text: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    if (text) controller.enqueue(encoder.encode(text))
  }
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        emit(filter.process(decoder.decode(chunk, { stream: true })), controller)
      },
      flush(controller) {
        emit(filter.process(decoder.decode()), controller)
        emit(filter.flush(), controller)
      },
    })
  )
}
