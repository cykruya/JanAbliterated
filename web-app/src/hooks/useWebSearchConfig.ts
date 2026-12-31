import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { localStorageKey } from '@/constants/localStorage'
import { backendStorage } from '@/lib/backendStorage'
import { getServiceHub } from '@/hooks/useServiceHub'

/**
 * How to ask a search engine and where the results are in its answer. The
 * websearch plugin reads this same object from settings.json
 * (`src-tauri/plugins/tauri-plugin-websearch/src/config.rs`).
 */
export type SearchEngineConfig = {
  url: string
  method: 'GET' | 'POST'
  headers: string
  body: string
  format: 'json' | 'html' | 'xml' | 'regex'
  payload: string
  results: string
  title: string
  link: string
  snippet: string
  date: string
}

export const EMPTY_SEARCH_ENGINE: SearchEngineConfig = {
  url: '',
  method: 'GET',
  headers: '',
  body: '',
  format: 'json',
  payload: '',
  results: '',
  title: '',
  link: '',
  snippet: '',
  date: '',
}

/** That of the backend, which reads it from the same place as the engine. */
export const DEFAULT_WEB_TIMEOUT_SECONDS = 30

/** Where the backend looks for the key; never written to settings.json. */
const API_KEY_SECRET = 'web-search-api-key'

type WebSearchConfigState = {
  webSearchEnabled: boolean
  engine: SearchEngineConfig
  apiKey: string
  /** For a search or a page. There is no limit with 0. */
  timeoutSeconds: number
  setWebSearchEnabled: (value: boolean) => void
  updateEngine: (changes: Partial<SearchEngineConfig>) => void
  setApiKey: (value: string) => void
  setTimeoutSeconds: (value: number) => void
}

// One write at a time, so that the last keystroke is the one that stays.
let keyWrite: Promise<unknown> = Promise.resolve()

export const useWebSearchConfig = create<WebSearchConfigState>()(
  persist(
    (set) => ({
      webSearchEnabled: false,
      engine: EMPTY_SEARCH_ENGINE,
      apiKey: '',
      timeoutSeconds: DEFAULT_WEB_TIMEOUT_SECONDS,
      setTimeoutSeconds: (timeoutSeconds) => set({ timeoutSeconds }),
      setWebSearchEnabled: (webSearchEnabled) => set({ webSearchEnabled }),
      updateEngine: (changes) =>
        set((state) => ({ engine: { ...state.engine, ...changes } })),
      setApiKey: (apiKey) => {
        set({ apiKey })
        keyWrite = keyWrite
          .then(() =>
            getServiceHub()
              .core()
              .invoke('set_secret', { key: API_KEY_SECRET, value: apiKey })
          )
          .catch((err) =>
            console.warn('Failed to save the web search API key:', err)
          )
      },
    }),
    {
      name: localStorageKey.settingWebSearch,
      storage: createJSONStorage(() => backendStorage),
      skipHydration: true,
      version: 1,
      // Before, there were `{query}`, `{count}` and `{api_key}`.
      migrate: (stored) => {
        const state = stored as WebSearchConfigState
        const engine = { ...EMPTY_SEARCH_ENGINE, ...state.engine }
        for (const field of ['url', 'headers', 'body'] as const) {
          engine[field] = engine[field]
            .split('{query}').join('$(QUERY)')
            .split('{count}').join('$(COUNT)')
            .split('{api_key}').join('$(APIKEY)')
        }
        return { ...state, engine }
      },
      partialize: (state) => ({
        webSearchEnabled: state.webSearchEnabled,
        engine: state.engine,
        timeoutSeconds: state.timeoutSeconds,
      }),
      onRehydrateStorage: () => (state) => {
        if (!state) return
        getServiceHub()
          .core()
          .invoke<string | null>('get_secret', { key: API_KEY_SECRET })
          .then((apiKey) => {
            if (apiKey) useWebSearchConfig.setState({ apiKey })
          })
          .catch(() => {})
      },
    }
  )
)

/** Resolves once every change made so far is where the backend reads it. */
export const webSearchSettled = (): Promise<unknown> => keyWrite

/** Whether models are offered the web tools: switched on, with an engine. */
export const isWebSearchActive = (
  state: Pick<
    WebSearchConfigState,
    'webSearchEnabled' | 'engine'
  > = useWebSearchConfig.getState()
): boolean => state.webSearchEnabled && state.engine.url.trim() !== ''
