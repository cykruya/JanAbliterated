import '@testing-library/jest-dom/vitest'
import { act, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/i18n', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import AttachmentIngestionDialog from '../AttachmentIngestionDialog'
import { useAttachmentIngestionPrompt } from '@/hooks/useAttachmentIngestionPrompt'

describe('AttachmentIngestionDialog', () => {
  it.each([true, false])('offers a copy only to a chat with a shell: off %s', (off) => {
    render(<AttachmentIngestionDialog />)
    act(() => {
      void useAttachmentIngestionPrompt
        .getState()
        .showPrompt({ name: 'a.txt' }, 0, 1, ['inline', 'copy', 'mcp:ssh'], off)
    })
    const copy = screen.getByRole('button', {
      name: 'common:attachmentsIngestion.copy',
    })
    if (off) expect(copy).toBeDisabled()
    else expect(copy).toBeEnabled()
    expect(!!screen.queryByText('settings:shell.filesNeedShell')).toBe(off)
    for (const option of ['inline', 'mcp']) {
      expect(
        screen.getByRole('button', {
          name: `common:attachmentsIngestion.${option}`,
        })
      ).toBeEnabled()
    }
    act(() => useAttachmentIngestionPrompt.getState().cancel())
  })
})
