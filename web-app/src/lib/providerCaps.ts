import {
  paramsSettings,
  type ParamDef,
  type SamplerCap,
} from '@/lib/predefinedParams'

/**
 * Which sampler settings the interface offers for a model. Jan knows what its own
 * engine does with them. Any other endpoint is whatever the user has made of it: it
 * gets all that is set, and says so itself if it does not want that.
 */

export type CapabilitySupport = 'supported' | 'maybe'

export interface ProviderCaps {
  /** Forwarded as-is; UI control rendered without warning. */
  supported: ReadonlySet<SamplerCap>
  /** Forwarded; UI control marked with "may be ignored by this endpoint". */
  maybe: ReadonlySet<SamplerCap>
}

const CORE_ONLY = new Set<SamplerCap>(['core', 'client_only'])

const set = (...c: SamplerCap[]) =>
  new Set<SamplerCap>([...CORE_ONLY, ...c])

const LLAMACPP: ProviderCaps = {
  supported: set(
    'penalties',
    'top_k',
    'min_p',
    'repetition',
    'mirostat',
    'dry',
    'xtc',
    'dynatemp',
    'typical_p',
    'top_n_sigma',
    'grammar',
    'json_schema',
    'ignore_eos',
    'sampler_order',
    'backend_sampling',
    'thinking_budget'
  ),
  maybe: new Set(),
}

const REMOTE: ProviderCaps = {
  supported: set(),
  maybe: new Set([
    'penalties',
    'top_k',
    'min_p',
    'repetition',
    'mirostat',
    'dry',
    'xtc',
    'dynatemp',
    'typical_p',
    'top_n_sigma',
    'grammar',
    'json_schema',
    'ignore_eos',
    'sampler_order',
    'backend_sampling',
    'thinking_budget',
  ]),
}

export function resolveProviderCaps(
  provider: Pick<ProviderObject, 'provider' | 'api_type'>
): ProviderCaps {
  if (provider.provider === 'llamacpp') return LLAMACPP
  return REMOTE
}

/** Wire format the provider speaks. Defaults to 'openai' when unset. */
export function getProviderApiType(
  provider: Pick<ProviderObject, 'api_type'> | undefined | null
): ProviderApiType {
  return provider?.api_type ?? 'openai'
}

/**
 * Jan is no website, so its requests say nothing of where they are from. Without
 * this, they would name the address of its window, which some servers refuse. An
 * empty one is left out (see `@tauri-apps/plugin-http`).
 */
export const NO_ORIGIN = { Origin: '' }

/** The Anthropic format wants a version on every request, unless the user has set one. */
export function ensureAnthropicVersion(headers: Record<string, string>): void {
  const name = 'anthropic-version'
  if (!Object.keys(headers).some((key) => key.toLowerCase() === name))
    headers[name] = '2023-06-01'
}

/**
 * True when the provider's AI SDK builds its own request shape, so the request
 * fetch cannot decode a tool image sentinel and the SDK must be handed the image
 * as structured tool output. Mirrors the dispatch in `ModelFactory.createModel`.
 */
export function buildsOwnToolImageRequest(
  provider: Pick<ProviderObject, 'api_type'>
): boolean {
  return getProviderApiType(provider) === 'anthropic'
}

export interface ParamSupportEntry {
  def: ParamDef
  /** Providers (by ID) that fully support this param. */
  supportedBy: string[]
  /** Providers (by ID) that may silently ignore it. */
  maybeBy: string[]
}

/**
 * Union of params across the given providers. Each entry records which
 * providers support vs. may-ignore the param so the UI can render a tooltip.
 * A param is included iff at least one provider lists it as supported or maybe.
 */
export function paramsForProviders(
  providers: Array<Pick<ProviderObject, 'provider' | 'api_type'>>
): ParamSupportEntry[] {
  const entries: ParamSupportEntry[] = []
  for (const def of Object.values(paramsSettings)) {
    if (def.capability === 'client_only') {
      entries.push({ def, supportedBy: providers.map((p) => p.provider), maybeBy: [] })
      continue
    }
    const supportedBy: string[] = []
    const maybeBy: string[] = []
    for (const p of providers) {
      const caps = resolveProviderCaps(p)
      if (caps.supported.has(def.capability)) supportedBy.push(p.provider)
      else if (caps.maybe.has(def.capability)) maybeBy.push(p.provider)
    }
    if (supportedBy.length + maybeBy.length === 0) continue
    entries.push({ def, supportedBy, maybeBy })
  }
  return entries
}
