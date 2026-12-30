import { beforeEach, describe, expect, it, vi } from 'vitest'

const getTools = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => ({ mcp: () => ({ getTools }) }),
}))

import { useAttachments } from '@/hooks/useAttachments'
import {
  accepts,
  extensionsOf,
  moveUploads,
  uploadMode,
  uploadServerOf,
  uploadServers,
} from '../mcpUploads'

const takes = (...accept: string[]) => ({ name: 'server', accept })

describe('mcpUploads', () => {
  beforeEach(() => {
    getTools.mockReset()
    useAttachments.setState({ parseMode: 'auto' })
  })

  it('lists the servers that say they take files', async () => {
    const tool = (server: string, upload?: unknown) => ({
      name: 't',
      description: '',
      inputSchema: {},
      server,
      ...(upload !== undefined && { _meta: { 'jan/fileUpload': upload } }),
    })
    getTools.mockResolvedValue([
      tool('fetch'),
      tool('ssh', { accept: ['*.*'], pathArgument: 'local_path' }),
      tool('ssh', { accept: ['*.txt'], pathArgument: 'other' }),
      tool('docs', { accept: ['*.pdf', 3], pathArgument: 'file' }),
      tool('any', { pathArgument: 'path' }),
      tool('broken', { accept: ['*.*'] }),
    ])
    expect(await uploadServers()).toEqual([
      { name: 'ssh', accept: ['*.*'] },
      { name: 'docs', accept: ['*.pdf'] },
      { name: 'any', accept: ['*.*'] },
    ])
  })

  it('knows which files a server takes', () => {
    expect(accepts(takes('*.*'), 'Makefile')).toBe(true)
    expect(accepts(takes('*'), 'a.b.c')).toBe(true)
    expect(accepts(takes('*.pdf', '*.tar.gz'), 'A.PDF')).toBe(true)
    expect(accepts(takes('*.pdf', '*.tar.gz'), 'a.tar.gz')).toBe(true)
    expect(accepts(takes('*.pdf'), 'a.pdf.exe')).toBe(false)
    expect(accepts(takes('*.pdf'), 'apdf')).toBe(false)
    expect(accepts(takes('IMG_????.jpg'), 'IMG_0001.jpg')).toBe(true)
    expect(accepts(takes(), 'a.txt')).toBe(false)
  })

  it('tells a file dialog what to show', () => {
    expect(extensionsOf(takes('*.pdf', '*.docx'))).toEqual(['pdf', 'docx'])
    expect(extensionsOf(takes('*.pdf', '*.*'))).toEqual(['*'])
    expect(extensionsOf(takes('IMG_*.jpg'))).toEqual(['*'])
    expect(extensionsOf(takes())).toEqual(['*'])
  })

  it('names the server in the mode', () => {
    expect(uploadServerOf(uploadMode('my: server'))).toBe('my: server')
    expect(uploadServerOf('copy')).toBeUndefined()
  })

  it('follows a server that is renamed, and forgets one that is deleted', () => {
    moveUploads('ssh', 'other')
    expect(useAttachments.getState().parseMode).toBe('auto')
    useAttachments.setState({ parseMode: 'mcp:ssh' })
    moveUploads('ssh', 'my server')
    expect(useAttachments.getState().parseMode).toBe('mcp:my server')
    moveUploads('my server')
    expect(useAttachments.getState().parseMode).toBe('auto')
  })
})
