import {
  paramsSettings,
  type ParamDef,
  type SamplerCap,
} from '@/lib/predefinedParams'

/**
 * Sampler capabilities by wire format. A remote endpoint is whatever the user
 * configured: the Anthropic format has a known parameter set, while an
 * OpenAI-compatible one may accept anything, so it falls through to a permissive
 * set.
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

const ANTHROPIC: ProviderCaps = {
  supported: set('top_k'),
  maybe: new Set(),
}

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

/**
 * Showing all common samplers (marked "may be ignored") for an endpoint of
 * unknown shape is more useful than hiding them.
 */
const CUSTOM_PERMISSIVE: ProviderCaps = {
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
  return getProviderApiType(provider) === 'anthropic'
    ? ANTHROPIC
    : CUSTOM_PERMISSIVE
}

/** Wire format the provider speaks. Defaults to 'openai' when unset. */
export function getProviderApiType(
  provider: Pick<ProviderObject, 'api_type'> | undefined | null
): ProviderApiType {
  return provider?.api_type ?? 'openai'
}

const ANTHROPIC_DEFAULT_HEADERS: Record<string, string> = {
  'anthropic-version': '2023-06-01',
  'anthropic-dangerous-direct-browser-access': 'true',
}

/**
 * The Anthropic format wants a version on every request, and an opt-in on those
 * carrying an `Origin`, which the webview's do. Adds both unless the caller set
 * them.
 */
export function ensureAnthropicHeaders(headers: Record<string, string>): void {
  const present = new Set(Object.keys(headers).map((h) => h.toLowerCase()))
  for (const [name, value] of Object.entries(ANTHROPIC_DEFAULT_HEADERS)) {
    if (!present.has(name)) headers[name] = value
  }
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

/**
 * Cross-param conflicts the wire format rejects (vs single-param rejections).
 * Returns the set of keys to drop from `parameters` to satisfy the rule.
 * Anthropic forbids sending `temperature` and `top_p` together. We keep
 * `temperature` (the more commonly tuned of the two) and drop `top_p`.
 */
export function getMutualExclusionDrops(
  parameters: Record<string, unknown>,
  apiType: ProviderApiType
): Set<string> {
  const drops = new Set<string>()
  if (
    apiType === 'anthropic' &&
    'temperature' in parameters &&
    'top_p' in parameters
  ) {
    drops.add('top_p')
  }
  return drops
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
