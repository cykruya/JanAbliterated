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
    ['shell', 'read'].map((name) => ({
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
const cowork = vi.hoisted(() => ({ enabled: false }))
vi.mock('@/lib/version', () => ({ isCoworkEnabled: () => cowork.enabled }))
vi.mock('@/lib/coworkTools', () => ({
  describedCoworkTools: async () => [
    { name: 'todo', description: 'Plans', inputSchema: {}, scope: 'cowork' },
    { name: 'web_search', description: 'x', inputSchema: {}, scope: 'chat' },
  ],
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
    cowork.enabled = false
    usePrompts.setState({ texts: {}, tools: {} })
  })

  it('changes a text and takes it back to its default', async () => {
    renderPage()
    const row = await open('prompt-title')
    const box = row.getByRole('textbox')
    const reset = row.getByTitle('settings:prompts.reset')
    expect(box).toHaveValue(PROMPTS.title)
    expect(row.getByText(/filledIn .*conversation/)).toBeInTheDocument()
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
    expect(screen.queryByTestId('tool-read')).not.toBeInTheDocument()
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
    expect(row.getByText(/filledIn .*%d seconds, %d call/)).toBeInTheDocument()
    fireEvent.change(box, { target: { value: '%2$d: noch %1$d s' } })
    expect(note('stillRunning', 15, 1)).toBe('1: noch 15 s')
    fireEvent.change(box, { target: { value: '' } })
    expect(note('stillRunning', 15, 1)).toBe('')
    await userEvent.click(row.getByTitle('settings:prompts.reset'))
    expect(box).toHaveValue(NOTES.stillRunning.text)
    expect(usePrompts.getState().texts).toEqual({})
    // These are with the settings of the MCP servers.
    expect(screen.queryByTestId('note-oldProgress')).not.toBeInTheDocument()
  })

  it('offers those of Cowork only where there is Cowork', async () => {
    const { unmount } = renderPage()
    expect(screen.queryByTestId('note-subagentSaved')).not.toBeInTheDocument()
    expect(screen.getByTestId('prompt-shellAdministrator')).toBeInTheDocument()
    expect(screen.getByTestId('tool-web_search')).toBeInTheDocument()
    expect(screen.queryByTestId('prompt-coworkIdentity')).not.toBeInTheDocument()
    unmount()

    cowork.enabled = true
    renderPage()
    expect(screen.getByTestId('prompt-coworkIdentity')).toBeInTheDocument()
    expect(screen.getByTestId('note-subagentSaved')).toBeInTheDocument()
    const row = await open('tool-todo')
    await userEvent.type(row.getByRole('textbox'), '!')
    expect(usePrompts.getState().tools).toEqual({ cowork: { todo: { '': 'Plans!' } } })
    // Shared with chats, so it is only there once.
    expect(screen.getAllByTestId('tool-web_search')).toHaveLength(1)
  })
})
