import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { localStorageKey } from '@/constants/localStorage'
import { backendStorage } from '@/lib/backendStorage'

export const DEFAULT_MEMORY_LIMIT = 2048

type MemorySettings = {
  /** How many characters of the notes go into each conversation, or 0 for all of them. */
  limit: number
  setLimit: (limit: number) => void
}

export const useMemorySettings = create<MemorySettings>()(
  persist(
    (set) => ({
      limit: DEFAULT_MEMORY_LIMIT,
      setLimit: (limit) => set({ limit }),
    }),
    {
      name: localStorageKey.settingMemories,
      storage: createJSONStorage(() => backendStorage),
      skipHydration: true,
    }
  )
)
