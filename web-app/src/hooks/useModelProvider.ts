import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { localStorageKey } from '@/constants/localStorage'
import { backendStorage } from '@/lib/backendStorage'
import { isLocalProvider } from '@/lib/utils'
import { API_KEY_FALLBACKS_SETTING_KEY } from '@/lib/provider-api-keys'

const API_KEY_SETTING_KEY = 'api-key'

// Secrets live only in the OS keyring (see register_provider_config), never in
// persisted settings storage. Strip the key chain from every provider before it
// is written to disk; the in-memory object keeps the keys (re-seeded from the
// keyring at boot in DataProvider) so synchronous consumers still work.
export function stripProviderSecrets(provider: ModelProvider): ModelProvider {
  const settings = provider.settings?.map((s) =>
    s.key === API_KEY_SETTING_KEY || s.key === API_KEY_FALLBACKS_SETTING_KEY
      ? { ...s, controller_props: { ...s.controller_props, value: '' } }
      : s
  )
  return {
    ...provider,
    api_key: undefined,
    api_key_fallbacks: undefined,
    ...(settings ? { settings } : {}),
  }
}

type ModelProviderState = {
  providers: ModelProvider[]
  selectedProvider: string
  selectedModel: Model | null
  deletedModels: string[]
  getModelBy: (modelId: string) => Model | undefined
  setProviders: (providers: ModelProvider[]) => void
  getProviderByName: (providerName: string) => ModelProvider | undefined
  updateProvider: (providerName: string, data: Partial<ModelProvider>) => void
  selectModelProvider: (
    providerName: string,
    modelName: string
  ) => Model | undefined
  addProvider: (provider: ModelProvider) => void
  deleteProvider: (providerName: string) => void
  deleteModel: (modelId: string) => void
  addDeletedModels: (modelIds: string[]) => void
}

export const useModelProvider = create<ModelProviderState>()(
  persist(
    (set, get) => ({
      providers: [],
      selectedProvider: 'llamacpp',
      selectedModel: null,
      deletedModels: [],
      getModelBy: (modelId: string) => {
        const provider = get().providers.find(
          (provider) => provider.provider === get().selectedProvider
        )
        if (!provider) return undefined
        return provider.models.find((model) => model.id === modelId)
      },
      setProviders: (providers) =>
        set((state) => {
          const existingProviders = state.providers
            .map((provider) => {
              return {
                ...provider,
                models: provider.models.filter(
                  (e) =>
                    ('id' in e || 'model' in e) &&
                    typeof (e.id ?? e.model) === 'string'
                ),
              }
            })

          // Ensure deletedModels is always an array
          const currentDeletedModels = Array.isArray(state.deletedModels)
            ? state.deletedModels
            : []

          // For the local provider the engine's list() is the source of
          // truth: a model only appears here if it is on disk. If an id was
          // previously soft-deleted but reappears in a fresh local listing,
          // the user has re-imported it and the tombstone must be cleared —
          // otherwise the merge below filters it out forever.
          const locallyPresentIds = new Set<string>()
          for (const p of providers) {
            if (!isLocalProvider(p.provider)) continue
            for (const m of p.models ?? []) {
              if (m?.id) locallyPresentIds.add(m.id)
            }
          }
          const effectiveDeletedModels =
            locallyPresentIds.size === 0
              ? currentDeletedModels
              : currentDeletedModels.filter((id) => !locallyPresentIds.has(id))

          const updatedProviders = providers.map((provider) => {
            const existingProvider = existingProviders.find(
              (x) => x.provider === provider.provider
            )
            const models = (existingProvider?.models || []).filter(
              (e) =>
                ('id' in e || 'model' in e) &&
                typeof (e.id ?? e.model) === 'string'
            )
            const mergedModels = [
              ...(provider?.models ?? []).filter(
                (e) =>
                  ('id' in e || 'model' in e) &&
                  typeof (e.id ?? e.model) === 'string' &&
                  !models.some((m) => m.id === e.id) &&
                  !effectiveDeletedModels.includes(e.id)
              ),
              ...models,
            ]
            const updatedModels = provider.models?.map((model) => {
              const existingModel = models.find((m) => m.id === model.id)
              const settings = existingModel?.settings || model.settings
              const userConfiguredCapabilities =
                (
                  existingModel as Model & {
                    _userConfiguredCapabilities?: boolean
                  }
                )?._userConfiguredCapabilities === true

              const engineCaps = model.capabilities || []
              const existingCaps = existingModel?.capabilities || []
              // What the user has switched on or off stays so.
              const mergedCapabilities = userConfiguredCapabilities
                ? existingCaps
                : [
                    ...engineCaps,
                    ...existingCaps.filter((c) => !engineCaps.includes(c)),
                  ]
              return {
                ...model,
                settings: settings,
                capabilities:
                  mergedCapabilities.length > 0 ? mergedCapabilities : undefined,
                displayName: existingModel?.displayName || model.displayName,
                ...(userConfiguredCapabilities
                  ? { _userConfiguredCapabilities: true as const }
                  : {}),
              }
            })

            const mergedSettings = provider.settings.map((setting) => {
              const existingSetting = provider.persist
                ? undefined
                : existingProvider?.settings?.find(
                    (x) => x.key === setting.key
                  )
              // Only the user's `value` is carried over from existing state;
              // metadata like `recommended` / `options` must always reflect
              // the fresh extension fetch (otherwise stale recommendations
              // and stale option lists outlive the underlying setting).
              const existingValue = (
                existingSetting?.controller_props as
                  | { value?: string | number | boolean }
                  | undefined
              )?.value
              return {
                ...setting,
                controller_props: {
                  ...setting.controller_props,
                  ...(existingSetting && existingValue !== undefined
                    ? { value: existingValue }
                    : {}),
                },
              }
            })

            // API keys live only in the OS keyring, never in provider settings.
            // The in-memory chain is preserved from existing state or the
            // keyring-seeded incoming provider (DataProvider).
            return {
              ...provider,
              // The user may have chosen another one, or none.
              icon: existingProvider?.icon ?? provider.icon,
              models: provider.persist ? updatedModels : mergedModels,
              settings: mergedSettings,
              api_key: existingProvider?.api_key || provider.api_key,
              api_key_fallbacks:
                existingProvider?.api_key_fallbacks ?? provider.api_key_fallbacks,
              base_url: existingProvider?.base_url || provider.base_url,
              active: existingProvider ? existingProvider?.active : true,
            }
          })
          const nextProviders = [
            ...updatedProviders,
            ...existingProviders.filter(
              (e) => !updatedProviders.some((p) => p.provider === e.provider)
            ),
          ]

          return effectiveDeletedModels === currentDeletedModels
            ? { providers: nextProviders }
            : {
                providers: nextProviders,
                deletedModels: effectiveDeletedModels,
              }
        }),
      updateProvider: (providerName, data) => {
        set((state) => {
          const providers = state.providers.map((provider) => {
            if (provider.provider === providerName) {
              return {
                ...provider,
                ...data,
              }
            }
            return provider
          })

          let selectedModel = state.selectedModel
          if (
            selectedModel &&
            state.selectedProvider === providerName &&
            Array.isArray(data.models)
          ) {
            selectedModel =
              data.models.find((model) => model.id === selectedModel?.id) ?? null
          }

          return {
            providers,
            selectedModel,
          }
        })
      },
      getProviderByName: (providerName: string) => {
        const provider = get().providers.find(
          (provider) => provider.provider === providerName
        )

        return provider
      },
      selectModelProvider: (providerName: string, modelName: string) => {
        // Find the model object
        const provider = get().providers.find(
          (provider) => provider.provider === providerName
        )

        let modelObject: Model | undefined = undefined

        if (provider && provider.models) {
          modelObject = provider.models.find((model) => model.id === modelName)
        }

        // Update state with provider name and model object
        set({
          selectedProvider: providerName,
          selectedModel: modelObject || null,
        })

        return modelObject
      },
      deleteModel: (modelId: string) => {
        set((state) => {
          // Ensure deletedModels is always an array
          const currentDeletedModels = Array.isArray(state.deletedModels)
            ? state.deletedModels
            : []

          return {
            providers: state.providers.map((provider) => {
              const models = provider.models.filter(
                (model) => model.id !== modelId
              )
              return {
                ...provider,
                models,
              }
            }),
            deletedModels: [...currentDeletedModels, modelId],
          }
        })
      },
      addDeletedModels: (modelIds: string[]) => {
        if (modelIds.length === 0) return
        set((state) => {
          const current = Array.isArray(state.deletedModels)
            ? state.deletedModels
            : []
          const next = new Set(current)
          modelIds.forEach((id) => next.add(id))
          if (next.size === current.length) return state
          return { deletedModels: Array.from(next) }
        })
      },
      addProvider: (provider: ModelProvider) => {
        set((state) => ({
          providers: [...state.providers, provider],
        }))
      },
      deleteProvider: (providerName: string) => {
        set((state) => ({
          providers: state.providers.filter(
            (provider) => provider.provider !== providerName
          ),
        }))
      },
    }),
    {
      name: localStorageKey.modelProvider,
      storage: createJSONStorage(() => backendStorage),
      // Async backend storage; hydrate explicitly after ServiceHub init.
      skipHydration: true,
      // Never persist API keys — they live in the OS keyring only.
      partialize: (state) => ({
        ...state,
        providers: state.providers.map(stripProviderSecrets),
      }),
      // Earlier builds had the same fields.
      migrate: (stored) => stored as ModelProviderState,
      version: 22,
    }
  )
)
