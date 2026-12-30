/**
 * What Chromium 96 lacks at run time and the app uses. The JavaScript library
 * is covered by core-js, see vite.ts; this is the rest. Runs before the app.
 */
import 'wicg-inert'
import { hasRules, type HasQuery } from './has.ts'

/** Filled in with the queries of the built stylesheets. */
const queries: HasQuery[] = JSON.parse('__HAS_QUERIES__')
let nextId = queries.length

// --- AbortSignal: reason (98), throwIfAborted (100), timeout (103), any (116) ---

const signal = AbortSignal.prototype
if (!('reason' in signal)) {
  const reasons = new WeakMap<AbortSignal, unknown>()
  const abort = AbortController.prototype.abort
  AbortController.prototype.abort = function (reason?: unknown) {
    if (!this.signal.aborted)
      reasons.set(
        this.signal,
        reason ??
          new DOMException('signal is aborted without reason', 'AbortError')
      )
    abort.call(this)
  }
  Object.defineProperty(signal, 'reason', {
    configurable: true,
    get(this: AbortSignal) {
      return reasons.get(this)
    },
  })
  AbortSignal.abort = (reason) => {
    const controller = new AbortController()
    controller.abort(reason)
    return controller.signal
  }
}
signal.throwIfAborted ??= function (this: AbortSignal) {
  if (this.aborted) throw this.reason
}
AbortSignal.timeout ??= (ms) => {
  const controller = new AbortController()
  setTimeout(
    () => controller.abort(new DOMException('signal timed out', 'TimeoutError')),
    ms
  )
  return controller.signal
}
AbortSignal.any ??= (signals) => {
  const controller = new AbortController()
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason)
      break
    }
    s.addEventListener('abort', () => controller.abort(s.reason), {
      signal: controller.signal,
    })
  }
  return controller.signal
}

// --- ReadableStream as an async iterable (124) ---

const stream = ReadableStream.prototype
if (!(Symbol.asyncIterator in stream)) {
  const values = async function* (
    this: ReadableStream,
    { preventCancel = false } = {}
  ) {
    const reader = this.getReader()
    let finished = false
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) {
          finished = true
          return
        }
        yield value
      }
    } catch (error) {
      finished = true
      throw error
    } finally {
      if (!finished && !preventCancel) await reader.cancel()
      reader.releaseLock()
    }
  }
  Object.assign(stream, { values, [Symbol.asyncIterator]: values })
}

// --- :has() (105) ---

const converted = new WeakSet<Node>()

/** A rule with a selector that the browser can't read has no effect. */
function valid({ subject, inner }: Omit<HasQuery, 'id'>) {
  try {
    document.createDocumentFragment().querySelector(`${subject}, :scope ${inner}`)
    return true
  } catch {
    return false
  }
}

function convertStyle(style: HTMLStyleElement) {
  if (converted.has(style) || !style.textContent?.includes(':has(')) return
  const rules = document.createElement('style')
  rules.textContent = hasRules(style.textContent, (subject, inner) => {
    let query = queries.find((q) => q.subject === subject && q.inner === inner)
    if (!query) {
      query = { id: nextId++, subject, inner }
      if (valid(query)) queries.push(query)
    }
    return `[data-has-${query.id}]`
  })
  converted.add(style).add(rules)
  style.after(rules)
}

function update() {
  document.querySelectorAll('style').forEach(convertStyle)
  for (const { id, subject, inner } of queries) {
    const name = `data-has-${id}`
    document.querySelectorAll(subject).forEach((element) => {
      const matches = element.querySelector(`:scope ${inner}`) !== null
      if (matches !== element.hasAttribute(name))
        element.toggleAttribute(name, matches)
    })
  }
}

if (!CSS.supports('selector(:has(a))')) {
  new MutationObserver(update).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
  })
  // :checked and :placeholder-shown change without a mutation.
  document.addEventListener('input', update, true)
  update()
}
