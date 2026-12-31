import { describe, expect, it } from 'vitest'
import {
  describeNativeToolCall,
  parseShellOutput,
  parseWebFetchOutput,
} from '../toolPresentation'

const search = { kind: 'web-search', detail: 'Exa' } as const
const fetchOrigin = { kind: 'web-fetch' } as const

describe('describeNativeToolCall', () => {
  it('builds a search bar from the query', () => {
    expect(describeNativeToolCall(search, 'web_search', { query: 'rust async', count: 5 })).toEqual(
      { variant: 'search', query: 'rust async', count: 5 }
    )
  })

  // Arguments stream in a character at a time; a partial query must still show.
  it('accepts a partially streamed query', () => {
    expect(describeNativeToolCall(search, 'web_search', { query: 'rust as' })).toEqual({
      variant: 'search',
      query: 'rust as',
    })
  })

  it('yields an empty bar before any argument has arrived', () => {
    expect(describeNativeToolCall(search, 'web_search', undefined)).toEqual({
      variant: 'search',
      query: '',
    })
  })

  it('ignores a non-numeric count', () => {
    expect(describeNativeToolCall(search, 'web_search', { query: 'q', count: 'five' })).toEqual({
      variant: 'search',
      query: 'q',
    })
  })

  it('builds an address bar for web fetch', () => {
    expect(describeNativeToolCall(fetchOrigin, 'web_fetch', { url: 'https://a.dev/x' })).toEqual({
      variant: 'address',
      url: 'https://a.dev/x',
    })
  })

  it('builds a documents bar for a RAG retrieve', () => {
    expect(
      describeNativeToolCall({ kind: 'rag' }, 'retrieve', {
        query: 'refund policy',
        top_k: 4,
        file_ids: ['a', 'b'],
      })
    ).toEqual({
      variant: 'documents',
      query: 'refund policy',
      count: 4,
      fileCount: 2,
    })
  })

  it('omits absent RAG modifiers', () => {
    expect(
      describeNativeToolCall({ kind: 'rag' }, 'retrieve', { query: 'q' })
    ).toEqual({ variant: 'documents', query: 'q' })
  })

  it('has no bar for other RAG tools or for MCP', () => {
    expect(
      describeNativeToolCall({ kind: 'rag' }, 'list_attachments', {})
    ).toBeUndefined()
    expect(
      describeNativeToolCall({ kind: 'rag' }, 'get_chunks', { file_id: 'f' })
    ).toBeUndefined()
    expect(
      describeNativeToolCall({ kind: 'mcp', detail: 'fs' }, 'read_file', {})
    ).toBeUndefined()
    expect(describeNativeToolCall(undefined, 'x', {})).toBeUndefined()
  })
})

describe('parseWebFetchOutput', () => {
  it('splits the title, url and body', () => {
    const page = parseWebFetchOutput(
      'Title: Async Rust\nURL: https://a.dev/x\n\nbody text here'
    )
    expect(page).toEqual({
      title: 'Async Rust',
      url: 'https://a.dev/x',
      content: 'body text here',
      truncated: false,
    })
  })

  it('detects the truncation marker without leaking it into the body', () => {
    const page = parseWebFetchOutput(
      'Title: T\nURL: https://a.dev\n\nbody\n\n[content truncated]'
    )
    expect(page?.truncated).toBe(true)
    expect(page?.content).toBe('body')
  })

  it('keeps a multi-line body intact', () => {
    const page = parseWebFetchOutput(
      'Title: T\nURL: https://a.dev\n\nline one\n\nline two'
    )
    expect(page?.content).toBe('line one\n\nline two')
  })

  it('treats an unprefixed blob as body-only', () => {
    expect(parseWebFetchOutput('just content')).toEqual({
      content: 'just content',
      truncated: false,
    })
  })

  it('unwraps a { content } envelope', () => {
    expect(parseWebFetchOutput({ content: 'inner' })?.content).toBe('inner')
  })

  it('omits empty header values', () => {
    const page = parseWebFetchOutput('Title: \nURL: \n\nbody')
    expect(page?.title).toBeUndefined()
    expect(page?.url).toBeUndefined()
  })

  it('is undefined for a non-text payload', () => {
    expect(parseWebFetchOutput({ kind: 'web' })).toBeUndefined()
    expect(parseWebFetchOutput(undefined)).toBeUndefined()
  })
})

const agent = { kind: 'agent' } as const

describe('describeNativeToolCall for agent tools', () => {
  it('builds a terminal from the command', () => {
    expect(describeNativeToolCall(agent, 'RunCommand', { command: 'ls -la' })).toEqual({
      variant: 'terminal',
      command: 'ls -la',
    })
  })

  // The command streams in like any other argument, so a partial one must show.
  it('accepts a partially streamed command', () => {
    expect(describeNativeToolCall(agent, 'RunCommand', { command: 'git pu' })).toEqual({
      variant: 'terminal',
      command: 'git pu',
    })
  })

  it('leaves other tools of saved chats to the general card', () => {
    expect(describeNativeToolCall(agent, 'read', { path: 'a.txt' })).toBeUndefined()
  })
})

describe('parseShellOutput', () => {
  it('splits the trailing exit marker off the body', () => {
    const r = parseShellOutput('total 0\nfile.txt\n[exit 0]')
    expect(r.text).toBe('total 0\nfile.txt')
    expect(r.exit).toBe(0)
    expect(r.signaled).toBe(false)
  })

  it('keeps a non-zero exit code', () => {
    const r = parseShellOutput('nope: not found\n[exit 127]')
    expect(r.text).toBe('nope: not found')
    expect(r.exit).toBe(127)
  })

  // What the shell prints itself is up to the user, who has set it, and is not taken off.
  it('leaves what the shell has printed as it is', () => {
    const r = parseShellOutput('a\r\nb\r\n\r\nExit code: 7')
    expect(r).toMatchObject({ text: 'a\r\nb\r\n\r\nExit code: 7', exit: undefined })
  })

  it('recognises a signal termination', () => {
    const r = parseShellOutput('partial\n[terminated by signal]')
    expect(r.text).toBe('partial')
    expect(r.signaled).toBe(true)
    expect(r.exit).toBeUndefined()
  })

  it('flags truncated output', () => {
    const r = parseShellOutput('tail lines\n[output truncated at 1 of 9 bytes]\n[exit 0]')
    expect(r.truncated).toBe(true)
    expect(r.exit).toBe(0)
  })

  // The order Rust actually emits: `finish()` appends the exit marker first and
  // the truncation notice after it. Anchoring the exit match to end-of-string
  // lost the code on exactly these runs.
  it('still finds the exit code when a truncation notice follows it', () => {
    const r = parseShellOutput(
      'tail lines\n[exit 2]\n[output truncated at 100 of 900 bytes; full output ' +
        'written to /tmp/x. Read that file in parts to see the rest]'
    )
    expect(r.exit).toBe(2)
    expect(r.truncated).toBe(true)
    expect(r.text).toBe('tail lines')
  })

  it('surfaces the sandbox hint separately from the body', () => {
    const r = parseShellOutput(
      "touch: cannot touch '/etc/x': Read-only file system\n[exit 1]\n" +
        '[sandbox: writes are limited to the workspace (/data/ws) and files under ' +
        'your home directory are not readable. Network access is disabled.]'
    )
    expect(r.exit).toBe(1)
    expect(r.text).toBe("touch: cannot touch '/etc/x': Read-only file system")
    expect(r.sandboxNote).toContain('writes are limited to the workspace')
    expect(r.sandboxNote).toContain('Network access is disabled')
  })

  it('has no sandbox note on an ordinary run', () => {
    expect(parseShellOutput('ok\n[exit 0]').sandboxNote).toBeUndefined()
  })

  // A command that prints an exit-marker-shaped line must not shadow the real one.
  it('takes the last exit marker when the output echoes one', () => {
    const r = parseShellOutput('log says [exit 0]\n[exit 3]')
    expect(r.exit).toBe(3)
    expect(r.text).toBe('log says [exit 0]')
  })

  it('strips notices from a signalled run too', () => {
    const r = parseShellOutput(
      'partial\n[terminated by signal]\n[sandbox: writes are limited to the workspace (X).]'
    )
    expect(r.signaled).toBe(true)
    expect(r.text).toBe('partial')
    expect(r.sandboxNote).toBe(
      '[sandbox: writes are limited to the workspace (X).]'
    )
  })

  // Mid-run there is no marker yet; the body is whatever has arrived.
  it('leaves an unfinished run without an exit code', () => {
    const r = parseShellOutput('still going')
    expect(r.text).toBe('still going')
    expect(r.exit).toBeUndefined()
    expect(r.signaled).toBe(false)
  })

  it('handles a wrapped content payload and no output at all', () => {
    expect(parseShellOutput({ content: 'hi\n[exit 0]' }).text).toBe('hi')
    expect(parseShellOutput(undefined).text).toBe('')
    expect(parseShellOutput(undefined).exit).toBeUndefined()
  })
})
