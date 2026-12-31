import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ProviderRequestFields } from '../ProviderRequestFields'

let now: ProviderRequestOptions | undefined
function Form() {
  const [request, setRequest] = useState<ProviderRequestOptions>()
  now = request
  return <ProviderRequestFields request={request} onChange={setRequest} />
}
const set = (name: string, value: string) =>
  fireEvent.change(screen.getByTestId(`provider-${name}`), { target: { value } })

describe('ProviderRequestFields', () => {
  it('keeps what differs from the default', async () => {
    render(<Form />)
    set('retries', '0')
    set('default_max_tokens', '900')
    set('reasoning_tags', 'think')
    set('extra_fields', '{"a": 1}')
    await userEvent.click(screen.getByTestId('provider-resend_without_reasoning'))
    expect(now).toEqual({
      retries: 0,
      default_max_tokens: 900,
      reasoning_tags: 'think',
      extra_fields: '{"a": 1}',
      resend_without_reasoning: false,
    })
    set('retries', '')
    set('default_max_tokens', '0')
    set('reasoning_tags', 'think thought')
    set('extra_fields', '')
    await userEvent.click(screen.getByTestId('provider-resend_without_reasoning'))
    expect(JSON.stringify(now)).toBe('{}')
  })

  it('says when the fields are no JSON object', () => {
    render(<Form />)
    expect(screen.queryByRole('alert')).toBeNull()
    set('extra_fields', '{"a": ')
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(now?.extra_fields).toBe('{"a": ')
  })
})
