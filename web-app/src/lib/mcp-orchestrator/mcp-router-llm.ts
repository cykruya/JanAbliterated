import { generateText, Output, type LanguageModel, type LanguageModelUsage } from 'ai'
import { z } from 'zod'
import type { ServerSummary } from '@/services/mcp/types'
import { useMCPServers } from '@/hooks/useMCPServers'
import { prompt } from '@/hooks/usePrompts'
import { maxRoutedServers } from './intent-classifier'

const routerSchema = z.object({
  selectedServers: z.array(z.string()),
})

export type LlmRouterErrorKind = 'none' | 'timeout' | 'abort' | 'error'

export type LlmRouterResult = {
  names: string[]
  durationMs: number
  errorKind: LlmRouterErrorKind
  /** Model returned server names that were all absent from the allow-list. */
  emptyValidatedSelection: boolean
  /** Present when the router call completed (including empty selection). */
  usage?: LanguageModelUsage
}

function isAbortLike(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.constructor?.name === 'AbortError')
  )
}

/**
 * Uses a small structured LLM call to pick MCP server names relevant to the user message.
 * On failure, returns empty `names` with `errorKind` set so the caller can fall back to keyword routing.
 */
export async function selectServersWithLlm(
  userMessage: string,
  summaries: ServerSummary[],
  model: LanguageModel,
  abortSignal?: AbortSignal
): Promise<LlmRouterResult> {
  const started = performance.now()
  const duration = () => Math.round(performance.now() - started)

  const allowed = new Set(summaries.map((s) => s.name))
  const lines = summaries.map(
    (s) =>
      `- ${s.name}: ${s.description || '(no description)'} [capabilities: ${s.capabilities.length ? s.capabilities.join(', ') : 'none'}]`
  )
  const max = Math.min(maxRoutedServers(), summaries.length)
  const system = prompt('routerInstructions', { max: String(max) })

  const routerAbort = new AbortController()
  let timeoutFired = false
  const onParentAbort = () => routerAbort.abort()
  if (abortSignal) {
    if (abortSignal.aborted) routerAbort.abort()
    else abortSignal.addEventListener('abort', onParentAbort, { once: true })
  }
  const { routerTimeoutSeconds } = useMCPServers.getState().settings
  const timeoutId = routerTimeoutSeconds
    ? setTimeout(() => {
        timeoutFired = true
        routerAbort.abort()
      }, routerTimeoutSeconds * 1000)
    : undefined

  try {
    const gen = await generateText({
      model,
      output: Output.object({
        schema: routerSchema,
        name: 'MCPRouterSelection',
      }),
      system: system || undefined,
      prompt: prompt('routerRequest', {
        servers: lines.join('\n'),
        message: userMessage,
      }),
      temperature: 0,
      // Enough for the names of all it may choose.
      maxOutputTokens: Math.max(256, 32 * max),
      abortSignal: routerAbort.signal,
    })
    const raw = gen.output.selectedServers
    const names = [...new Set(raw.filter((n) => allowed.has(n)))].slice(
      0,
      max
    )
    const emptyValidatedSelection =
      raw.length > 0 && names.length === 0 ? true : false

    return {
      names,
      durationMs: duration(),
      errorKind: 'none',
      emptyValidatedSelection,
      usage: gen.usage,
    }
  } catch (error: unknown) {
    if (isAbortLike(error)) {
      if (abortSignal?.aborted) {
        return {
          names: [],
          durationMs: duration(),
          errorKind: 'abort',
          emptyValidatedSelection: false,
        }
      }
      if (timeoutFired) {
        return {
          names: [],
          durationMs: duration(),
          errorKind: 'timeout',
          emptyValidatedSelection: false,
        }
      }
      return {
        names: [],
        durationMs: duration(),
        errorKind: 'abort',
        emptyValidatedSelection: false,
      }
    }
    return {
      names: [],
      durationMs: duration(),
      errorKind: 'error',
      emptyValidatedSelection: false,
    }
  } finally {
    clearTimeout(timeoutId)
    abortSignal?.removeEventListener('abort', onParentAbort)
  }
}
