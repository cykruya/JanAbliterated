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

/**
 * How much there may be of everything. There is no limit with 0. The backend reads
 * them from the same place as the engine, and has the same defaults.
 */
export type WebLimits = {
  /** For a search or a page. */
  timeoutSeconds: number
  /** The results of a search if the model does not say how many it wants. */
  defaultResults: number
  mostResults: number
  /** The characters of what a result says of its page. */
  snippetCharacters: number
  pageMegabytes: number
}

export const DEFAULT_WEB_LIMITS: WebLimits = {
  timeoutSeconds: 30,
  defaultResults: 5,
  mostResults: 20,
  snippetCharacters: 500,
  pageMegabytes: 16,
}

/** What the backend says it is if there is nothing else: many sites turn away what is no browser. */
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/96.0.4664.110 Safari/537.36'

/** Where the backend looks for the key; never written to settings.json. */
const API_KEY_SECRET = 'web-search-api-key'

type WebSearchConfigState = {
  webSearchEnabled: boolean
  engine: SearchEngineConfig
  apiKey: string
  limits: WebLimits
  userAgent: string
  setWebSearchEnabled: (value: boolean) => void
  updateEngine: (changes: Partial<SearchEngineConfig>) => void
  setApiKey: (value: string) => void
  setLimits: (values: Partial<WebLimits>) => void
  setUserAgent: (value: string) => void
}

// One write at a time, so that the last keystroke is the one that stays.
let keyWrite: Promise<unknown> = Promise.resolve()

export const useWebSearchConfig = create<WebSearchConfigState>()(
  persist(
    (set) => ({
      webSearchEnabled: false,
      engine: EMPTY_SEARCH_ENGINE,
      apiKey: '',
      limits: DEFAULT_WEB_LIMITS,
      userAgent: '',
      setLimits: (values) =>
        set(({ limits }) => ({ limits: { ...limits, ...values } })),
      setUserAgent: (userAgent) => set({ userAgent }),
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
      partialize: (state) => ({
        webSearchEnabled: state.webSearchEnabled,
        engine: state.engine,
        limits: state.limits,
        userAgent: state.userAgent,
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
