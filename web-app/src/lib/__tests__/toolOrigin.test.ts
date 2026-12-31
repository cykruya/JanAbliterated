import { describe, expect, it } from 'vitest'
import { resolveToolOrigin } from '../toolOrigin'

const context = {
  isRagTool: false,
  isAgentTool: false,
  webSearch: true,
  searchEngine: 'bing.com',
}

describe('resolveToolOrigin', () => {
  it('attributes web_search to the configured search engine', () => {
    expect(resolveToolOrigin('web_search', context)).toEqual({
      kind: 'web-search',
      detail: 'bing.com',
    })
  })

  it('tracks a change of search engine', () => {
    expect(
      resolveToolOrigin('web_search', {
        ...context,
        searchEngine: 'localhost',
      })
    ).toEqual({ kind: 'web-search', detail: 'localhost' })
  })

  it('recognises web_fetch', () => {
    expect(resolveToolOrigin('web_fetch', context)).toEqual({
      kind: 'web-fetch',
    })
  })

  it('recognises a RAG tool', () => {
    expect(
      resolveToolOrigin('search_documents', { ...context, isRagTool: true })
    ).toEqual({ kind: 'rag' })
  })

  it('names the MCP server for a server tool', () => {
    expect(
      resolveToolOrigin('read_file', { ...context, mcpServer: 'filesystem' })
    ).toEqual({ kind: 'mcp', detail: 'filesystem' })
  })

  // Then, the tool of the server has the name of the server in its own.
  it('takes a web tool for one of ours while those are on', () => {
    const both = { ...context, mcpServer: 'someserver' }
    expect(resolveToolOrigin('web_search', both)).toEqual({
      kind: 'web-search',
      detail: 'bing.com',
    })
    expect(
      resolveToolOrigin('web_search', { ...both, webSearch: false })
    ).toEqual({ kind: 'mcp', detail: 'someserver' })
  })

  it('prefers RAG over MCP when both somehow match', () => {
    expect(
      resolveToolOrigin('search_documents', {
        ...context,
        isRagTool: true,
        mcpServer: 'someserver',
      })
    ).toEqual({ kind: 'rag' })
  })

  it('recognises a built-in agent tool', () => {
    expect(
      resolveToolOrigin('memory_read', { ...context, isAgentTool: true })
    ).toEqual({ kind: 'agent' })
  })

  // Mirrors the thread route, where agent tools are dispatched before MCP, so a
  // filesystem server exposing `read` does not claim the built-in one's card.
  it('prefers the built-in agent tool over a same-named MCP tool', () => {
    expect(
      resolveToolOrigin('read', {
        ...context,
        isAgentTool: true,
        mcpServer: 'filesystem',
      })
    ).toEqual({ kind: 'agent' })
  })

  it('is undefined for an unknown tool', () => {
    expect(resolveToolOrigin('mystery', context)).toBeUndefined()
  })
})
