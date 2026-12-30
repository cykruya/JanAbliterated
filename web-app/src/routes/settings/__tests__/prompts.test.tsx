import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: unknown) => config,
}))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      [key, ...Object.values(values ?? {})].join(' '),
  }),
}))
vi.mock('@/containers/HeaderPage', () => ({ default: () => null }))
vi.mock('@/containers/SettingsMenu', () => ({ default: () => null }))
vi.mock('@/lib/agentTools', () => ({
  CHAT_AGENT_TOOL_NAMES: new Set(['shell']),
  getAgentToolSchemas: async () =>
    ['shell'].map((name) => ({
      function: {
        name,
        description: `The ${name}`,
        parameters: {
          type: 'object',
          properties: { command: { type: 'string', description: 'What to run' } },
        },
      },
    })),
}))
vi.mock('@/hooks/useServiceHub', () => {
  const hub = { rag: () => ({ getTools: async () => [] }) }
  return { useServiceHub: () => hub, getServiceHub: () => hub }
})

import { Route } from '../prompts'
import { note, usePrompts } from '@/hooks/usePrompts'
import { NOTES } from '@/lib/notes'
import { PROMPTS } from '@/lib/prompts'

const renderPage = () => {
  const Page = (Route as unknown as { component: React.ComponentType }).component
  return render(<Page />)
}
const open = async (id: string) => {
  const row = await screen.findByTestId(id)
  await userEvent.click(within(row).getAllByRole('button')[0])
  return within(row)
}

describe('prompt settings', () => {
  beforeEach(() => {
    usePrompts.setState({ texts: {}, tools: {} })
  })

  it('changes a text and takes it back to its default', async () => {
    renderPage()
    const row = await open('prompt-title')
    const box = row.getByRole('textbox')
    const reset = row.getByTitle('settings:prompts.reset')
    expect(box).toHaveValue(PROMPTS.title)
    expect(row.getByText(/filledIn .*\$\(CONVERSATION\)/)).toBeInTheDocument()
    expect(reset).toBeDisabled()

    await userEvent.type(box, '!')
    expect(usePrompts.getState().texts).toEqual({ title: `${PROMPTS.title}!` })
    expect(row.getByText('settings:prompts.changed')).toBeInTheDocument()
    await userEvent.click(reset)
    expect(box).toHaveValue(PROMPTS.title)
    expect(usePrompts.getState().texts).toEqual({})
  })

  it('changes what the model is told of a tool that chats have', async () => {
    renderPage()
    const row = await open('tool-shell')
    await userEvent.type(row.getByLabelText('shell command'), '!')
    expect(usePrompts.getState().tools).toEqual({
      chat: { shell: { command: 'What to run!' } },
    })
    const reset = row.getAllByTitle('settings:prompts.reset')
    expect(reset[0]).toBeDisabled()
    await userEvent.click(reset[1])
    expect(usePrompts.getState().tools).toEqual({})
  })

  it('changes a note in the results of tools, or leaves it out', async () => {
    renderPage()
    const row = await open('note-stillRunning')
    const box = row.getByRole('textbox')
    expect(box).toHaveValue(NOTES.stillRunning.text)
    expect(row.getByText(/filledIn .*\$\(SECONDS\), \$\(CALL\)/)).toBeInTheDocument()
    fireEvent.change(box, { target: { value: '$(CALL): noch $(Seconds) s' } })
    expect(note('stillRunning', 15, 1)).toBe('1: noch 15 s')
    fireEvent.change(box, { target: { value: '' } })
    expect(note('stillRunning', 15, 1)).toBe('')
    await userEvent.click(row.getByTitle('settings:prompts.reset'))
    expect(box).toHaveValue(NOTES.stillRunning.text)
    expect(usePrompts.getState().texts).toEqual({})
    // These are with the settings of the MCP servers.
    expect(screen.queryByTestId('note-oldProgress')).not.toBeInTheDocument()
  })

  it('has the texts of all modes of the shell, and those of the web search', async () => {
    renderPage()
    await screen.findByTestId('tool-shell')
    for (const id of [
      'prompt-shellAppcontainer',
      'prompt-shellOnline',
      'prompt-shellOffline',
      'prompt-shellLocal',
      'prompt-shellNotLocal',
      'prompt-shellRewound',
      'prompt-shellAdministrator',
      'note-subagentSaved',
      'tool-web_search',
    ])
      expect(screen.getByTestId(id)).toBeInTheDocument()
  })
})
