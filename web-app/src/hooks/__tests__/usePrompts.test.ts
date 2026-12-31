import { beforeEach, describe, expect, it } from 'vitest'
import { describeTool, prompt, serverTools, usePrompts } from '../usePrompts'
import { PROMPTS } from '@/lib/prompts'

const schema = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'The path' },
    files: {
      type: 'array',
      items: { type: 'object', properties: { name: { type: 'string' } } },
    },
  },
}
const { setPrompt, setToolText, renameScope, removeScope } =
  usePrompts.getState()

describe('usePrompts', () => {
  beforeEach(() => usePrompts.setState({ texts: {}, tools: {} }))

  it('keeps only what differs from the default', () => {
    setPrompt('title', 'Name it: $(CONVERSATION)')
    expect(prompt('title', { conversation: 'Hi' })).toBe('Name it: Hi')
    setPrompt('title', PROMPTS.title)
    expect(usePrompts.getState().texts).toEqual({})
    setPrompt('title', '')
    expect(prompt('title')).toBe('')
    setPrompt('title', undefined)
    expect(usePrompts.getState().texts).toEqual({})
    expect(prompt('title', { conversation: 'Hi' })).toContain('Hi')
  })

  it('converts what an earlier version has saved', async () => {
    const { migrate } = usePrompts.persist.getOptions()
    const texts = {
      title: 'Name it: {{conversation}} {{ x }}',
      oldProgress: 'vor %d s, 100%%',
      memory: '',
    }
    const tools = { chat: { read: { '': 'Mine {{x}} %d' } } }
    expect(migrate!({ texts, tools }, 0)).toEqual({
      texts: {
        title: 'Name it: $(CONVERSATION) {{ x }}',
        oldProgress: 'vor $(SECONDS) s, 100%',
        memory: '',
      },
      tools,
    })
  })

  it("follows a tool's own texts except for those the user has changed", () => {
    const scope = serverTools('files')
    setToolText(scope, 'read', 'files[].name', 'Its name')
    const tool = describeTool(scope, 'read', 'Reads files', schema)
    expect(tool.description).toBe('Reads files')
    expect(tool.schema).toEqual({
      ...schema,
      properties: {
        path: schema.properties.path,
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string', description: 'Its name' } },
          },
        },
      },
    })
    // A newer server may say something else, or offer something else.
    expect(describeTool(scope, 'read', 'Reads', {}).description).toBe('Reads')
    expect(describeTool(scope, 'write', 'Writes', schema).schema).toBe(schema)
    expect(describeTool('chat', 'read', 'x', schema).schema).toBe(schema)

    setToolText(scope, 'read', '', 'Mine')
    expect(describeTool(scope, 'read', 'Reads', schema).description).toBe('Mine')
    // What comes from the settings is not among what has been changed.
    expect(
      describeTool(scope, 'read', 'Reads', schema, 'Write Nu.').description
    ).toBe('Write Nu.\n\nMine')
    setToolText(scope, 'read', '', '')
    expect(
      describeTool(scope, 'read', 'Reads', schema, 'Write Nu.').description
    ).toBe('Write Nu.')
    setToolText(scope, 'read', '', undefined)
    setToolText(scope, 'read', 'files[].name', undefined)
    expect(usePrompts.getState().tools).toEqual({})
  })

  it('goes along with a server that is renamed or deleted', () => {
    setToolText('mcp:a', 'read', '', 'Mine')
    renameScope('mcp:a', 'mcp:b')
    expect(usePrompts.getState().tools).toEqual({ 'mcp:b': { read: { '': 'Mine' } } })
    renameScope('mcp:none', 'mcp:c')
    removeScope('mcp:b')
    expect(usePrompts.getState().tools).toEqual({})
  })
})
