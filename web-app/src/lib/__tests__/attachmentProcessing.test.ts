import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  applyIngestionChoices,
  needsIngestionChoice,
  processAttachmentsForSend,
  promptIngestionChoices,
  resolveAutoInlineBudget,
  type AttachmentProcessingResult,
} from '../attachmentProcessing'
import type { Attachment, ParseMode } from '@/types/attachment'
import { useAttachmentIngestionPrompt } from '@/hooks/useAttachmentIngestionPrompt'
import { useAttachments } from '@/hooks/useAttachments'
import { useChatShell } from '@/hooks/useChatShell'
import { toast } from 'sonner'

const isTextFileMock = vi.fn(async (_path: string) => true)
const uploadFileMock = vi.fn()
const { copyMock, uploadServersMock } = vi.hoisted(() => ({
  copyMock: vi.fn(),
  uploadServersMock: vi.fn(),
}))
vi.mock('@/lib/agentTools', () => ({ copyToWorkDirectory: copyMock }))
vi.mock('@/lib/mcpUploads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/mcpUploads')>()),
  uploadServers: uploadServersMock,
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))

beforeEach(() => {
  isTextFileMock.mockReset().mockResolvedValue(true)
  uploadFileMock.mockReset()
  copyMock
    .mockReset()
    .mockImplementation(async (_thread: string, path: string) =>
      path.replace('/tmp/', '/work/')
    )
  uploadServersMock.mockReset().mockResolvedValue([])
  useChatShell.setState({ mode: 'appcontainer', offThreads: {} })
})

// Minimal mock for ServiceHub methods used by processAttachmentsForSend
const createMockServiceHub = (overrides: Record<string, unknown> = {}) => ({
  uploads: () => ({
    ingestImage: vi
      .fn()
      .mockResolvedValue({ id: 'img-1', size: 100 }),
    ingestFileAttachment: vi
      .fn()
      .mockResolvedValue({ id: 'doc-1', size: 500, chunkCount: 3 }),
    ingestFileAttachmentForProject: vi
      .fn()
      .mockResolvedValue({ id: 'proj-doc-1', size: 500, chunkCount: 5 }),
    ...overrides,
  }),
  rag: () => ({
    isTextFile: isTextFileMock,
    parseDocument: vi.fn().mockResolvedValue('parsed document text'),
  }),
  mcp: () => ({ uploadFile: uploadFileMock }),
})

const getModelPropsMock = vi.fn()
let propsExtensionAvailable = true
vi.mock('@/lib/llamacppRouterProps', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/llamacppRouterProps')>()),
  getLocalPropsExtension: (provider: string) =>
    propsExtensionAvailable &&
    (provider === 'llamacpp' || provider === 'mlx')
      ? { getModelProps: getModelPropsMock }
      : undefined,
}))

const modelWithCtx = (value: string | number): Model => ({
  id: 'm1',
  settings: {
    ctx_len: {
      key: 'ctx_len',
      title: 'Context Size',
      description: '',
      controller_type: 'input',
      controller_props: { value },
    },
  },
})

const docAttachment = (overrides: Partial<Attachment> = {}): Attachment => ({
  name: 'report.pdf',
  type: 'document',
  path: '/tmp/report.pdf',
  fileType: 'pdf',
  ...overrides,
})

const imageAttachment = (overrides: Partial<Attachment> = {}): Attachment => ({
  name: 'photo.jpg',
  type: 'image',
  base64: 'abc123',
  mimeType: 'image/jpeg',
  ...overrides,
})

describe('processAttachmentsForSend', () => {
  const threadId = 'thread-1'

  describe('images', () => {
    it('ingests unprocessed images and returns them with id', async () => {
      const hub = createMockServiceHub()
      const img = imageAttachment()

      const result = await processAttachmentsForSend({
        attachments: [img],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments).toHaveLength(1)
      expect(result.processedAttachments[0].id).toBe('img-1')
      expect(result.processedAttachments[0].processed).toBe(true)
    })

    it('skips already-processed images', async () => {
      const hub = createMockServiceHub()
      const img = imageAttachment({ processed: true, id: 'existing-id' })

      const result = await processAttachmentsForSend({
        attachments: [img],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].id).toBe('existing-id')
      expect(hub.uploads().ingestImage).not.toHaveBeenCalled()
    })
  })

  describe('documents — parseMode routing', () => {
    it('uses inline mode when parseMode is "inline"', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'inline' })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].injectionMode).toBe('inline')
      expect(result.processedAttachments[0].inlineContent).toBe(
        'parsed document text'
      )
      expect(result.hasEmbeddedDocuments).toBe(false)
    })

    it('uses embeddings mode when parseMode is "embeddings"', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'embeddings' })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].injectionMode).toBe('embeddings')
      expect(result.processedAttachments[0].id).toBe('doc-1')
      expect(result.hasEmbeddedDocuments).toBe(true)
    })

    it('says so when what the user has chosen cannot be done', async () => {
      const failingParse = vi.fn().mockRejectedValue(new Error('parse failed'))
      const send = (parseMode?: ParseMode) =>
        processAttachmentsForSend({
          attachments: [docAttachment({ parseMode })],
          threadId,
          serviceHub: {
            ...createMockServiceHub(),
            rag: () => ({
              isTextFile: async () => true,
              parseDocument: failingParse,
            }),
          } as any,
          parsePreference: 'auto',
          contextThreshold: 1000,
        })

      await expect(send('inline')).rejects.toThrow('parse failed')
      // Up to Jan, it goes another way.
      const { processedAttachments } = await send()
      expect(processedAttachments[0].injectionMode).toBe('embeddings')
    })

    it('skips already-processed documents', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({
        processed: true,
        id: 'existing-doc',
        injectionMode: 'embeddings',
      })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].id).toBe('existing-doc')
      expect(hub.uploads().ingestFileAttachment).not.toHaveBeenCalled()
    })

    it('has the files of a project searched unless the user says otherwise', async () => {
      const send = (doc: Attachment) =>
        processAttachmentsForSend({
          attachments: [doc],
          threadId,
          projectId: 'proj-1',
          serviceHub: createMockServiceHub() as any,
          parsePreference: 'auto',
        })

      const { processedAttachments } = await send(docAttachment({}))
      expect(processedAttachments[0].injectionMode).toBe('embeddings')
      expect(processedAttachments[0].id).toBe('proj-doc-1')
      const chosen = await send(docAttachment({ parseMode: 'inline' }))
      expect(chosen.processedAttachments[0].injectionMode).toBe('inline')
    })
  })

  describe('files that do not go into the message', () => {
    const send = (
      doc: Attachment,
      parsePreference: ParseMode,
      more: { projectId?: string; contextThreshold?: number } = {}
    ) => {
      const hub = createMockServiceHub()
      return processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference,
        ...more,
      })
    }

    it('copies what is no text while the shell is on', async () => {
      isTextFileMock.mockResolvedValue(false)
      const { processedAttachments, hasEmbeddedDocuments } = await send(
        docAttachment(),
        'auto',
        { contextThreshold: 1000 }
      )
      expect(copyMock).toHaveBeenCalledWith(threadId, '/tmp/report.pdf')
      expect(processedAttachments[0]).toMatchObject({
        processed: true,
        injectionMode: 'copied',
        note: 'The user attached the file report.pdf. A copy is in your work directory: /work/report.pdf',
      })
      expect(hasEmbeddedDocuments).toBe(false)
    })

    it('embeds what is no text while the shell is off', async () => {
      isTextFileMock.mockResolvedValue(false)
      useChatShell.setState({ offThreads: { [threadId]: true } })
      const { processedAttachments } = await send(docAttachment(), 'auto', {
        contextThreshold: 1000,
      })
      expect(processedAttachments[0].injectionMode).toBe('embeddings')
      expect(copyMock).not.toHaveBeenCalled()
    })

    it('leaves the files of a project to all of its chats', async () => {
      isTextFileMock.mockResolvedValue(false)
      const project = { projectId: 'p1' }
      const auto = await send(docAttachment(), 'auto', project)
      expect(auto.processedAttachments[0].injectionMode).toBe('embeddings')
      const copy = await send(docAttachment(), 'copy', project)
      expect(copy.processedAttachments[0].injectionMode).toBe('copied')
    })

    it('does not copy a file that the model could not open', async () => {
      useChatShell.setState({ offThreads: { [threadId]: true } })
      await expect(send(docAttachment(), 'copy')).rejects.toThrow('the shell is off')
      useChatShell.setState({ mode: 'disabled', offThreads: {} })
      await expect(send(docAttachment(), 'copy')).rejects.toThrow('the shell is off')
      expect(copyMock).not.toHaveBeenCalled()
      useChatShell.setState({ mode: 'appcontainer' })
    })

    it.each([true, false])('converts line endings in a chat: %s', async (convert) => {
      useAttachments.setState({ convertLineEndings: convert })
      const parseDocument = vi.fn().mockResolvedValue('text')
      await processAttachmentsForSend({
        attachments: [docAttachment()],
        threadId,
        serviceHub: {
          ...createMockServiceHub(),
          rag: () => ({ isTextFile: async () => true, parseDocument }),
        } as any,
        parsePreference: 'inline',
      })
      expect(parseDocument).toHaveBeenCalledWith(
        '/tmp/report.pdf',
        'pdf',
        convert,
        50
      )
    })

    it('refuses to include what is no text', async () => {
      isTextFileMock.mockResolvedValue(false)
      await expect(send(docAttachment(), 'inline')).rejects.toThrow('UTF-16LE')
    })

    it('hands a file to the MCP server that is set', async () => {
      uploadFileMock.mockResolvedValue({
        tool: 'ssh_upload',
        text: 'Sent to ~/report.pdf',
        kept: null,
      })
      const { processedAttachments } = await send(docAttachment(), 'mcp:ssh')
      expect(uploadFileMock).toHaveBeenCalledWith(
        'ssh',
        threadId,
        '/tmp/report.pdf'
      )
      expect(processedAttachments[0].injectionMode).toBe('uploaded')
      expect(processedAttachments[0].note).toContain(
        'Its tool ssh_upload answered:\nSent to ~/report.pdf'
      )
    })

    it('sends the message although the server did not take the file', async () => {
      uploadFileMock.mockResolvedValue({
        tool: 'ssh_upload',
        text: 'Not connected',
        kept: '/work/uploads/report.pdf',
      })
      const { processedAttachments } = await send(docAttachment(), 'mcp:ssh')
      expect(processedAttachments[0].injectionMode).toBe('failed')
      expect(processedAttachments[0].note).toContain('Not connected')
      expect(processedAttachments[0].note).toContain('/work/uploads/report.pdf')
      expect(toast.error).toHaveBeenCalledWith('ssh did not take report.pdf', {
        description: 'Not connected',
      })
    })

    it('does not send the message while the server is off', async () => {
      uploadFileMock.mockRejectedValue('ssh is not running')
      await expect(send(docAttachment(), 'mcp:ssh')).rejects.toThrow(
        'ssh is not running'
      )
    })

    it('does nothing again with a file that is where it belongs', async () => {
      const doc = docAttachment({ processed: true, injectionMode: 'copied' })
      const result = await send(doc, 'copy')
      expect(result).toEqual({
        processedAttachments: [doc],
        hasEmbeddedDocuments: false,
      })
      expect(copyMock).not.toHaveBeenCalled()
    })
  })

  describe('callbacks', () => {
    it('calls updateAttachmentProcessing for each document', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'embeddings' })
      const updateFn = vi.fn()

      await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
        updateAttachmentProcessing: updateFn,
      })

      // Called with 'processing' then 'done'
      expect(updateFn).toHaveBeenCalledWith('report.pdf', 'processing')
      expect(updateFn).toHaveBeenCalledWith(
        'report.pdf',
        'done',
        expect.objectContaining({ processed: true, injectionMode: 'embeddings' })
      )
    })

    it('fires onIngestProgress for multi-file uploads', async () => {
      const hub = createMockServiceHub()
      const docs = [
        docAttachment({ name: 'a.pdf', path: '/a.pdf', parseMode: 'embeddings' }),
        docAttachment({ name: 'b.pdf', path: '/b.pdf', parseMode: 'embeddings' }),
      ]
      const progressFn = vi.fn()

      await processAttachmentsForSend({
        attachments: docs,
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
        onIngestProgress: progressFn,
      })

      // Initial: {completed: 0, total: 2}, then increments
      expect(progressFn).toHaveBeenCalledWith({ completed: 0, total: 2 })
      expect(progressFn).toHaveBeenCalledWith({ completed: 1, total: 2 })
      expect(progressFn).toHaveBeenCalledWith({ completed: 2, total: 2 })
    })
  })

  describe('mixed attachments', () => {
    it('processes images and documents together', async () => {
      const hub = createMockServiceHub()
      const img = imageAttachment()
      const doc = docAttachment({ parseMode: 'embeddings' })

      const result = await processAttachmentsForSend({
        attachments: [img, doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments).toHaveLength(2)
      expect(result.processedAttachments[0].type).toBe('image')
      expect(result.processedAttachments[1].type).toBe('document')
      expect(result.hasEmbeddedDocuments).toBe(true)
    })
  })

  describe('resolveAutoInlineBudget', () => {
    beforeEach(() => {
      getModelPropsMock.mockReset()
      propsExtensionAvailable = true
    })

    it('scales the configured ctx_len by the ratio', async () => {
      await expect(
        resolveAutoInlineBudget(modelWithCtx(8192), 'llamacpp', 0.75)
      ).resolves.toBe(6144)
      await expect(
        resolveAutoInlineBudget(modelWithCtx('16384'), 'llamacpp', 0.5)
      ).resolves.toBe(8192)
      expect(getModelPropsMock).not.toHaveBeenCalled()
    })

    it('falls back to the launched window when ctx_len is left to auto-fit', async () => {
      getModelPropsMock.mockResolvedValue({ nCtx: 4096 })
      await expect(
        resolveAutoInlineBudget(modelWithCtx(''), 'llamacpp', 0.75)
      ).resolves.toBe(3072)
      expect(getModelPropsMock).toHaveBeenCalledWith('m1')
    })

    it('leaves out what the conversation already uses', async () => {
      await expect(
        resolveAutoInlineBudget(modelWithCtx(8192), 'llamacpp', 0.75, 5000)
      ).resolves.toBe(1144)
    })

    it('is undefined once the conversation has used up the budget', async () => {
      await expect(
        resolveAutoInlineBudget(modelWithCtx(8192), 'llamacpp', 0.75, 7000)
      ).resolves.toBeUndefined()
    })

    it('is undefined when the local model is not loaded yet', async () => {
      getModelPropsMock.mockRejectedValue(new Error('not loaded'))
      await expect(
        resolveAutoInlineBudget(modelWithCtx(''), 'llamacpp', 0.75)
      ).resolves.toBeUndefined()
    })

    it('is undefined for cloud models, which report no context window', async () => {
      await expect(
        resolveAutoInlineBudget({ id: 'gpt' }, 'openai', 0.75)
      ).resolves.toBeUndefined()
    })

    it('is undefined without a model or with a non-positive ratio', async () => {
      await expect(
        resolveAutoInlineBudget(undefined, 'llamacpp', 0.75)
      ).resolves.toBeUndefined()
      await expect(
        resolveAutoInlineBudget(modelWithCtx(8192), 'llamacpp', 0)
      ).resolves.toBeUndefined()
    })
  })

  describe('needsIngestionChoice', () => {
    it('asks in prompt mode regardless of the budget', () => {
      expect(needsIngestionChoice(docAttachment(), 'prompt', true)).toBe(true)
    })

    it('decides auto mode by size when a budget is known', () => {
      expect(needsIngestionChoice(docAttachment(), 'auto', true)).toBe(false)
    })

    it('asks in auto mode only when no budget is known', () => {
      expect(needsIngestionChoice(docAttachment(), 'auto', false)).toBe(true)
    })

    it('asks for a document recorded as auto when the budget is gone', () => {
      expect(
        needsIngestionChoice(docAttachment({ parseMode: 'auto' }), 'inline', false)
      ).toBe(true)
    })

    it('does not ask what to do with a file that is no text', () => {
      const doc = docAttachment({ isText: false })
      expect(needsIngestionChoice(doc, 'auto', false)).toBe(false)
      expect(needsIngestionChoice(doc, 'prompt', false)).toBe(true)
    })

    it('never asks for explicit modes or already-routed documents', () => {
      expect(needsIngestionChoice(docAttachment(), 'inline', false)).toBe(false)
      expect(
        needsIngestionChoice(docAttachment({ parseMode: 'embeddings' }), 'prompt', false)
      ).toBe(false)
      expect(
        needsIngestionChoice(docAttachment({ injectionMode: 'inline' }), 'prompt', false)
      ).toBe(false)
    })
  })

  describe('promptIngestionChoices', () => {
    const answerNextPrompt = async (choice: 'inline' | 'embeddings' | undefined) => {
      await vi.waitFor(() =>
        expect(useAttachmentIngestionPrompt.getState().isModalOpen).toBe(true)
      )
      const state = useAttachmentIngestionPrompt.getState()
      if (choice) state.choose(choice)
      else state.cancel()
    }

    it('collects one choice per document, keyed by path', async () => {
      const docs = [
        docAttachment({ path: '/a.pdf' }),
        docAttachment({ path: '/b.pdf' }),
      ]
      const pending = promptIngestionChoices(docs, threadId)
      await answerNextPrompt('inline')
      await answerNextPrompt('embeddings')
      const choices = await pending
      expect([...(choices ?? [])]).toEqual([
        ['/a.pdf', 'inline'],
        ['/b.pdf', 'embeddings'],
      ])
    })

    it('offers only what can be done with the file', async () => {
      uploadServersMock.mockResolvedValue([
        { name: 'ssh', accept: ['*.*'] },
        { name: 'photos', accept: ['*.jpg'] },
      ])
      const pending = promptIngestionChoices(
        [
          docAttachment({ path: '/a.txt', name: 'a.txt', size: 5 }),
          docAttachment({ path: '/b.jpg', name: 'b.jpg', isText: false }),
          docAttachment({ path: '/c.txt', name: 'c.txt', size: 11 }),
        ],
        threadId,
        10
      )
      const seen: string[][] = []
      for (let i = 0; i < 3; i++) {
        await vi.waitFor(() =>
          expect(useAttachmentIngestionPrompt.getState()).toMatchObject({
            isModalOpen: true,
            currentIndex: i,
          })
        )
        seen.push(useAttachmentIngestionPrompt.getState().options)
        useAttachmentIngestionPrompt.getState().choose('copy')
        await Promise.resolve()
      }
      expect(seen).toEqual([
        ['inline', 'embeddings', 'copy', 'mcp:ssh'],
        ['embeddings', 'copy', 'mcp:ssh', 'mcp:photos'],
        ['copy', 'mcp:ssh'],
      ])
      expect((await pending)?.size).toBe(3)
    })

    it('is undefined as soon as the user cancels', async () => {
      const pending = promptIngestionChoices([
        docAttachment({ path: '/a.pdf' }),
        docAttachment({ path: '/b.pdf' }),
      ], threadId)
      await answerNextPrompt(undefined)
      await expect(pending).resolves.toBeUndefined()
      expect(useAttachmentIngestionPrompt.getState().isModalOpen).toBe(false)
    })

    it('records each choice as the document parse mode', () => {
      const docs = [
        docAttachment({ path: '/a.pdf', parseMode: 'auto' }),
        docAttachment({ path: '/b.pdf', parseMode: 'auto' }),
        imageAttachment(),
      ]
      const applied = applyIngestionChoices(
        docs,
        new Map([['/a.pdf', 'inline' as const]])
      )
      expect(applied.map((a) => a.parseMode)).toEqual(['inline', 'auto', undefined])
    })
  })
})
