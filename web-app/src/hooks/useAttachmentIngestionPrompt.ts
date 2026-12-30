import type { Attachment, ParseMode } from '@/types/attachment'
import { create } from 'zustand'

type AttachmentSummary = Pick<Attachment, 'name' | 'size'>

export type IngestionChoice = Exclude<ParseMode, 'auto' | 'prompt'>

type AttachmentIngestionState = {
  isModalOpen: boolean
  currentAttachment: AttachmentSummary | null
  currentIndex: number
  totalCount: number
  /** What can be done with the current one. */
  options: IngestionChoice[]
  /** Whether the shell is off, without which no copy can be read. */
  shellOff: boolean
  resolver: ((choice: IngestionChoice | undefined) => void) | null
  showPrompt: (
    attachment: AttachmentSummary,
    currentIndex: number,
    totalCount: number,
    options: IngestionChoice[],
    shellOff?: boolean
  ) => Promise<IngestionChoice | undefined>
  choose: (choice: IngestionChoice) => void
  cancel: () => void
}

export const useAttachmentIngestionPrompt = create<AttachmentIngestionState>()(
  (set, get) => ({
    isModalOpen: false,
    currentAttachment: null,
    currentIndex: 0,
    totalCount: 0,
    options: [],
    shellOff: false,
    resolver: null,
    showPrompt: async (
      attachment,
      currentIndex,
      totalCount,
      options,
      shellOff = false
    ) => {
      return new Promise<IngestionChoice | undefined>((resolve) => {
        set({
          isModalOpen: true,
          currentAttachment: attachment,
          currentIndex,
          totalCount,
          options,
          shellOff,
          resolver: resolve,
        })
      })
    },
    choose: (choice) => {
      const { resolver } = get()
      resolver?.(choice)
      set({ isModalOpen: false, currentAttachment: null, resolver: null })
    },
    cancel: () => {
      const { resolver } = get()
      resolver?.(undefined)
      set({ isModalOpen: false, currentAttachment: null, resolver: null })
    },
  })
)
