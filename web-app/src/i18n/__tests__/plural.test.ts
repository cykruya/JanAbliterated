import { describe, it, expect } from 'vitest'
import i18n from '../setup'

/**
 * Several resource keys exist only in i18next's `_one`/`_other` plural form
 * (htmlArtifact.unresolvedAssets). The custom `t` must resolve those when a numeric `count` is passed, or the
 * raw key renders at the user.
 */
describe('i18n plural resolution', () => {
  const assets = (count: number) =>
    i18n.t('common:htmlArtifact.unresolvedAssets', { count })

  it('picks the _one form for count 1', () => {
    expect(assets(1)).toContain('1 asset reference ')
  })

  it('picks the _other form for other counts', () => {
    expect(assets(3)).toContain('3 asset references')
    expect(assets(0)).toContain('0 asset references')
  })

  it('still resolves plain keys with a count present', () => {
    expect(i18n.t('common:close', { count: 2 })).toBe('Close')
  })
})
