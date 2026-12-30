import { invoke } from '@tauri-apps/api/core'
import { SearchResult, FetchedPage } from './types'

export { SearchResult, FetchedPage } from './types'

/** Searches with the engine set up in Settings. */
export async function webSearch(
  query: string,
  count?: number
): Promise<SearchResult[]> {
  return await invoke('plugin:websearch|web_search', { query, count })
}

/** Reads one page as text. */
export async function webFetch(url: string): Promise<FetchedPage> {
  return await invoke('plugin:websearch|web_fetch', { url })
}
