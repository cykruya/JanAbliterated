import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const iconFromFile = vi.hoisted(() => vi.fn())
const toastError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/providerIcon', () => ({ iconFromFile }))
vi.mock('sonner', () => ({ toast: { error: toastError } }))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { AddProviderDialog } from '../AddProviderDialog'
import { providerPresets } from '@/constants/providers'

const onCreate = vi.fn()
const open = async () => {
  render(
    <AddProviderDialog onCreateProvider={onCreate}>
      <button>open</button>
    </AddProviderDialog>
  )
  await userEvent.click(screen.getByText('open'))
}
const choose = async (name: string) => {
  await userEvent.click(screen.getByTestId('provider-preset-trigger'))
  await userEvent.click(await screen.findByRole('menuitem', { name: new RegExp(`${name}$`) }))
}
const icon = () => screen.getByTestId('provider-icon')
const type = (field: string, text: string) =>
  userEvent.type(screen.getByTestId(`provider-${field}-input`), text)
const create = () =>
  userEvent.click(screen.getByRole('button', { name: /create/i }))

describe('AddProviderDialog', () => {
  beforeEach(() => {
    onCreate.mockReset()
    toastError.mockReset()
    iconFromFile.mockReset().mockResolvedValue('data:image/png;base64,mine')
  })

  it('has the icon of a preset in the form, like the rest of it', async () => {
    await open()
    await choose('OpenRouter')
    const { name, icon: preset, baseUrl } = providerPresets.find(
      (preset) => preset.name === 'OpenRouter'
    )!
    expect(screen.getByTestId('provider-name-input')).toHaveValue(name)
    expect(icon().querySelector('img')).toHaveAttribute('src', preset)
    await type('api-key', 'k')
    await create()
    expect(onCreate).toHaveBeenCalledWith(name, baseUrl, 'k', 'openai', preset)
  })

  it('takes any image for any provider, and does without', async () => {
    await open()
    await type('name', 'werwerwer')
    expect(icon()).toHaveTextContent('w')
    const file = new File(['x'], 'mine.png', { type: 'image/png' })
    await userEvent.upload(screen.getByTestId('provider-icon-input'), file)
    expect(iconFromFile).toHaveBeenCalledWith(file)
    await waitFor(() =>
      expect(icon().querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,mine')
    )
    await userEvent.click(screen.getByText('provider:removeIcon'))
    expect(icon()).toHaveTextContent('w')
    await userEvent.upload(screen.getByTestId('provider-icon-input'), file)
    await type('base-url', 'http://localhost:1234/v1')
    await type('api-key', 'k')
    await create()
    expect(onCreate).toHaveBeenCalledWith(
      'werwerwer', 'http://localhost:1234/v1', 'k', 'openai', 'data:image/png;base64,mine'
    )
  })

  it('keeps the icon if another file is no image', async () => {
    await open()
    await choose('xAI')
    iconFromFile.mockRejectedValue(new Error('no'))
    await userEvent.upload(
      screen.getByTestId('provider-icon-input'),
      new File(['x'], 'broken.png', { type: 'image/png' })
    )
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('provider:invalidIcon'))
    expect(icon().querySelector('img')).toHaveAttribute(
      'src',
      providerPresets.find(({ name }) => name === 'xAI')!.icon
    )
  })
})
