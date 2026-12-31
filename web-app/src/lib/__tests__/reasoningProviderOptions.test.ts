import { describe, expect, it } from 'vitest'
import { buildReasoningProviderOptions } from '../reasoningProviderOptions'

const modelWith = (settings: Record<string, unknown>, id?: string) =>
  ({ id, settings }) as unknown as Model

const reasoning = (value: string) => ({
  reasoning: { controller_props: { value } },
})
const budget = (value: string) => ({
  thinking_budget_tokens: { controller_props: { value } },
})

// Names do not matter, only the API format does.
const anthropic = { provider: 'mine', api_type: 'anthropic' as const }
const openai = { provider: 'other', api_type: 'openai' as const }

describe('buildReasoningProviderOptions', () => {
  it('returns undefined for unknown/local providers', () => {
    expect(
      buildReasoningProviderOptions({ provider: 'llamacpp' }, modelWith(reasoning('on')))
    ).toBeUndefined()
    expect(buildReasoningProviderOptions(undefined, null)).toBeUndefined()
  })


  describe('anthropic', () => {
    it('maps reasoning off to disabled thinking', () => {
      expect(
        buildReasoningProviderOptions(anthropic, modelWith(reasoning('off')))
      ).toEqual({ anthropic: { thinking: { type: 'disabled' } } })
    })

    it('maps reasoning on to adaptive thinking (no token guess)', () => {
      expect(
        buildReasoningProviderOptions(anthropic, modelWith(reasoning('on')))
      ).toEqual({
        anthropic: { thinking: { type: 'adaptive', display: 'summarized' } },
      })
    })

    it('returns undefined at provider default', () => {
      expect(
        buildReasoningProviderOptions(anthropic, modelWith({}))
      ).toBeUndefined()
    })

    it('sends adaptive thinking with summarized display on 4.7+ models', () => {
      expect(
        buildReasoningProviderOptions(
          anthropic,
          modelWith(reasoning('on'), 'claude-opus-4-8')
        )
      ).toEqual({
        anthropic: { thinking: { type: 'adaptive', display: 'summarized' } },
      })
    })

    // Newer models take the one form, older ones the other. Which it is, the user says.
    it('goes by the budget the user has chosen, whatever the model is called', () => {
      for (const id of ['claude-haiku-4-5-20251001', 'my-model']) {
        expect(
          buildReasoningProviderOptions(anthropic, modelWith(budget('high'), id))
        ).toEqual({
          anthropic: { thinking: { type: 'enabled', budgetTokens: 16384 } },
        })
        expect(
          buildReasoningProviderOptions(anthropic, modelWith(reasoning('on'), id))
        ).toEqual({
          anthropic: { thinking: { type: 'adaptive', display: 'summarized' } },
        })
      }
    })
  })

  describe('openai', () => {
    it('maps each concrete budget level to a reasoning effort', () => {
      const cases: Array<[string, string]> = [
        ['low', 'low'],
        ['medium', 'medium'],
        ['high', 'high'],
        ['xhigh', 'xhigh'],
      ]
      for (const [level, effort] of cases) {
        expect(
          buildReasoningProviderOptions(openai, modelWith(budget(level)))
        ).toEqual({
          openaiCompatible: { reasoningEffort: effort },
        })
      }
    })

    it('treats unlimited as no explicit effort (model default)', () => {
      expect(
        buildReasoningProviderOptions(openai, modelWith(budget('unlimited')))
      ).toBeUndefined()
    })

    it('returns undefined when no level is chosen (reasoning off has no effort)', () => {
      expect(
        buildReasoningProviderOptions(openai, modelWith(reasoning('off')))
      ).toBeUndefined()
      expect(buildReasoningProviderOptions(openai, modelWith({}))).toBeUndefined()
    })
  })
})
