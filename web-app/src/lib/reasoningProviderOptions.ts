import type { JSONObject } from '@ai-sdk/provider'
import {
  isThinkingBudgetLevelKey,
  type ThinkingBudgetLevelKey,
} from './thinkingBudget'

type ReasoningChoice = 'auto' | 'on' | 'off' | undefined

// OpenAI's reasoning_effort is a discrete level (no token budget). Our shared
// thinking-budget levels map 1:1; 'unlimited' has no effort equivalent and is
// treated as "no explicit effort" (model default), matching the UI's Default.
const LEVEL_TO_OPENAI_EFFORT: Partial<Record<ThinkingBudgetLevelKey, string>> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
}

// The AI SDK adds budget_tokens on top of max_tokens, so these are safe caps
// regardless of the request's output limit (Anthropic minimum is 1024).
export const ANTHROPIC_LEVEL_BUDGET_TOKENS: Record<
  Exclude<ThinkingBudgetLevelKey, 'unlimited'>,
  number
> = {
  low: 4096,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
}

function readReasoning(model: Model | null | undefined): ReasoningChoice {
  const v = model?.settings?.reasoning?.controller_props?.value
  return v === 'on' || v === 'off' || v === 'auto' ? v : undefined
}

function readBudgetLevel(
  model: Model | null | undefined
): ThinkingBudgetLevelKey | undefined {
  const v = model?.settings?.thinking_budget_tokens?.controller_props?.value
  return isThinkingBudgetLevelKey(v) ? v : undefined
}

/**
 * Translate Jan's shared reasoning settings (reasoning on/off/auto + thinking
 * budget level) into the per-request `providerOptions` the AI SDK expects for a
 * remote endpoint, by its wire format:
 *
 * - Anthropic: `thinking` with a budget if the user has chosen one, which is what older
 *   models take, or else adaptive, for the newer ones; or disabled.
 * - OpenAI: `reasoning_effort` discrete level (no budget).
 *
 * Returns undefined when the user left reasoning at the endpoint's default.
 */
export function buildReasoningProviderOptions(
  provider: Pick<ModelProvider, 'provider' | 'api_type'> | undefined,
  model: Model | null | undefined
): Record<string, JSONObject> | undefined {
  if (!provider || provider.provider === 'llamacpp') return undefined

  const reasoning = readReasoning(model)
  const level = readBudgetLevel(model)

  if (provider.api_type === 'anthropic') {
    if (reasoning === 'off') {
      return { anthropic: { thinking: { type: 'disabled' } } }
    }
    if (level && level !== 'unlimited') {
      const budgetTokens = ANTHROPIC_LEVEL_BUDGET_TOKENS[level]
      return { anthropic: { thinking: { type: 'enabled', budgetTokens } } }
    }
    if (reasoning === 'on' || level) {
      // Without that, some models think, but say nothing of it.
      return {
        anthropic: { thinking: { type: 'adaptive', display: 'summarized' } },
      }
    }
    return undefined
  }

  // There is no universal 'off' here; only a concrete effort level maps
  // ('unlimited' = model default).
  const effort = level ? LEVEL_TO_OPENAI_EFFORT[level] : undefined
  return effort ? { openaiCompatible: { reasoningEffort: effort } } : undefined
}
