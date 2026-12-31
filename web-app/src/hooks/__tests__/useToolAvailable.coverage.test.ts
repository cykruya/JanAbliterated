import { describe, it, expect, beforeEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'

vi.mock('@/constants/localStorage', () => ({
  localStorageKey: {
    toolAvailability: 'tool-availability-settings',
  },
}))

import { useToolAvailable } from '../useToolAvailable'

type Migrate = (state: unknown, version: number) => any

const getMigrate = (): Migrate | undefined =>
  (useToolAvailable as any).persist?.getOptions().migrate

describe('useToolAvailable - coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useToolAvailable.setState({ disabledTools: [], defaultsInitialized: false })
  })

  it('isDefaultsInitialized starts false; mark flips it', () => {
    const { result } = renderHook(() => useToolAvailable())
    expect(result.current.isDefaultsInitialized()).toBe(false)
    act(() => result.current.markDefaultsAsInitialized())
    expect(result.current.isDefaultsInitialized()).toBe(true)
  })

})
