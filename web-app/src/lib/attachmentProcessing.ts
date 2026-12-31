import { ServiceHub } from '@/services'
import type { Attachment, ParseMode } from '@/types/attachment'
import { toast } from 'sonner'
import { estimateTokens } from '@/lib/context-manager'
import {
  useAttachmentIngestionPrompt,
  type IngestionChoice,
} from '@/hooks/useAttachmentIngestionPrompt'
import { useAttachments } from '@/hooks/useAttachments'
import { chatShellMode } from '@/hooks/useChatShell'
import { prompt } from '@/hooks/usePrompts'
import { copyToWorkDirectory } from '@/lib/agentTools'
import {
  accepts,
  uploadMode,
  uploadServerOf,
  uploadServers,
} from '@/lib/mcpUploads'
import {
  getLocalPropsExtension,
  readCtxLen,
} from '@/lib/llamacppRouterProps'

type AttachmentProcessingStatus = 'processing' | 'done' | 'error' | 'clear_all'

export type AttachmentIngestProgress = {
  completed: number
  total: number
}

type AttachmentProcessingOptions = {
  attachments: Attachment[]
  threadId: string
  projectId?: string
  serviceHub: ServiceHub
  selectedProvider?: string
  /** Token budget under which an 'auto' document is inlined; see resolveAutoInlineBudget. */
  contextThreshold?: number
  parsePreference: ParseMode
  updateAttachmentProcessing?: (
    name: string,
    status: AttachmentProcessingStatus,
    updatedAttachment?: Partial<Attachment>
  ) => void
  /** Fired when attachment ingestion advances (multi-file uploads). */
  onIngestProgress?: (state: AttachmentIngestProgress) => void
}

export type AttachmentProcessingResult = {
  processedAttachments: Attachment[]
  hasEmbeddedDocuments: boolean
}

const formatAttachmentError = (err: unknown): string => {
  if (!err) return 'Unknown error'
  if (err instanceof Error) return err.message || err.toString()
  if (typeof err === 'string') return err
  if (Array.isArray(err)) {
    const parts = err.map((e) => formatAttachmentError(e)).filter(Boolean)
    return parts.length
      ? Array.from(new Set(parts)).join('; ')
      : 'Unknown error'
  }
  if (typeof err === 'object') {
    const obj = err as Record<string, unknown>
    const candidates = [obj.message, obj.reason, obj.detail]
    for (const val of candidates) {
      if (typeof val === 'string' && val.trim().length > 0) {
        return val
      }
    }
    const nestedSources = [obj.error, obj.cause]
    for (const nested of nestedSources) {
      if (nested && typeof nested === 'object') {
        const nestedMsg = formatAttachmentError(nested)
        if (nestedMsg && nestedMsg !== 'Unknown error') {
          return nestedMsg
        }
      } else if (typeof nested === 'string' && nested.trim().length > 0) {
        return nested
      }
    }
    if (typeof obj.code === 'string' && obj.code.trim().length > 0) {
      return obj.code
    }
    try {
      return JSON.stringify(obj)
    } catch {
      return String(err)
    }
  }
  return String(err)
}

/**
 * `docs` with what is known of their content: whether they are text, in UTF-8 or
 * UTF-16LE. Names say nothing about it, so everything else goes by this.
 */
export const withKinds = (
  docs: Attachment[],
  serviceHub: ServiceHub
): Promise<Attachment[]> =>
  Promise.all(
    docs.map(async (doc) => {
      if (doc.type !== 'document' || doc.processed) return doc
      if (doc.isText !== undefined || !doc.path) return doc
      const isText = await serviceHub
        .rag()
        .isTextFile(doc.path)
        .catch((e) => {
          console.warn(`Failed to read ${doc.name}:`, e)
          return false
        })
      return { ...doc, isText }
    })
  )

/**
 * What is to be done with a document whose content is known: what the user has set or
 * chosen for it. If that is up to Jan, those of a project are for all of its
 * conversations.
 */
export const routeOf = (
  doc: Attachment,
  parsePreference: ParseMode,
  { threadId, projectId }: { threadId?: string; projectId?: string }
): ParseMode => {
  const mode = doc.parseMode ?? parsePreference
  if (mode === 'copy' || uploadServerOf(mode) !== undefined) return mode
  if (mode !== 'auto') return mode
  if (projectId) return 'embeddings'
  if (doc.isText !== false) return mode
  // Nothing to read for the model, but its shell may have programs that can.
  return chatShellMode(threadId) === 'disabled' ? 'embeddings' : 'copy'
}

/** Whether Jan itself reads a document, which is what its size is limited for. */
export const isRead = (route: ParseMode): boolean =>
  route === 'auto' || route === 'inline' || route === 'embeddings'

/**
 * Token budget an 'auto' document may use to be inlined: the model's context
 * window times the user's auto-inline ratio. Only local models have a window
 * the app knows (configured ctx_len, or the launched n_ctx when ctx_len is
 * left to auto-fit and the model is already loaded). Cloud providers expose
 * no context-window metadata, so they get undefined and the user is asked.
 * `usedTokens` is what the conversation already occupies: a document that
 * fits the bare window can still overflow it on top of a long thread.
 */
export const resolveAutoInlineBudget = async (
  model: Model | null | undefined,
  provider: string | undefined,
  ratio: number | undefined,
  usedTokens = 0
): Promise<number | undefined> => {
  if (!model || typeof ratio !== 'number' || !(ratio > 0)) return undefined
  let ctxLen = readCtxLen(model.settings?.ctx_len?.controller_props?.value)
  if (!ctxLen) {
    try {
      const props = await getLocalPropsExtension(provider)?.getModelProps?.(
        model.id
      )
      ctxLen = readCtxLen(props?.nCtx)
    } catch {
      // Not loaded yet: the window is unknown until the router launches it.
    }
  }
  if (!ctxLen) return undefined
  const budget = Math.floor(ctxLen * ratio) - usedTokens
  return budget > 0 ? budget : undefined
}

/**
 * Whether the user must pick inline vs embeddings for a document. 'auto' only
 * asks when there is no budget to decide by size. Checked at attach time and
 * again at send time, since the budget can disappear in between (model
 * switched or unloaded, conversation grown).
 */
export const needsIngestionChoice = (
  doc: Attachment,
  parsePreference: ParseMode,
  hasInlineBudget: boolean
): boolean => {
  if (doc.processed || doc.injectionMode) return false
  const preference = doc.parseMode ?? parsePreference
  return (
    preference === 'prompt' ||
    (preference === 'auto' && !hasInlineBudget && doc.isText !== false)
  )
}

/**
 * Asks the user, one document at a time, what to do with it. Resolves to each
 * choice keyed by document path, or undefined as soon as the user cancels.
 * `maxBytes` is the most that Jan reads of a document itself.
 */
export const promptIngestionChoices = async (
  docs: Attachment[],
  threadId: string | undefined,
  maxBytes = Infinity
): Promise<Map<string, IngestionChoice> | undefined> => {
  const choices = new Map<string, IngestionChoice>()
  const servers = await uploadServers().catch((e) => {
    console.error('Failed to list the MCP servers:', e)
    return []
  })
  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i]
    const options: IngestionChoice[] = []
    if ((doc.size ?? 0) <= maxBytes) {
      if (doc.isText !== false) options.push('inline')
      options.push('embeddings')
    }
    options.push('copy')
    for (const server of servers) {
      if (accepts(server, doc.name)) options.push(uploadMode(server.name))
    }
    const choice = await useAttachmentIngestionPrompt
      .getState()
      .showPrompt(
        doc,
        i,
        docs.length,
        options,
        chatShellMode(threadId) === 'disabled'
      )
    if (!choice) return undefined
    if (doc.path) choices.set(doc.path, choice)
  }
  return choices
}

/** Records each choice as its document's parseMode, which send time honours. */
export const applyIngestionChoices = (
  attachments: Attachment[],
  choices: Map<string, IngestionChoice>
): Attachment[] =>
  attachments.map((att) => {
    const mode = att.path ? choices.get(att.path) : undefined
    return mode ? { ...att, parseMode: mode } : att
  })

export const notText = (names: string): string =>
  `${names}: only text in UTF-8 or UTF-16LE can be included in a chat`

/** Only its shell gives the model access to the work directory. */
export const needsShell = (name: string): string =>
  `${name}: the model cannot open files in the work directory while the shell is off`

/** Puts a file where the conversation's shell can reach it. */
const copied = async (
  name: string,
  source: string,
  threadId: string
): Promise<Partial<Attachment>> => {
  const path = await copyToWorkDirectory(threadId, source)
  return {
    injectionMode: 'copied',
    note: prompt('fileCopied', { name, path }),
  }
}

/** Hands a file to an MCP server. That it did not take it, the model is told. */
const uploaded = async (
  name: string,
  source: string,
  threadId: string,
  server: string,
  serviceHub: ServiceHub
): Promise<Partial<Attachment>> => {
  const { tool, text, kept } = await serviceHub
    .mcp()
    .uploadFile(server, threadId, source)
  if (kept === null) {
    return {
      injectionMode: 'uploaded',
      note: prompt('fileUploaded', { name, server, tool, result: text }),
    }
  }
  toast.error(`${server} did not take ${name}`, { description: text })
  return {
    injectionMode: 'failed',
    note: prompt('fileNotUploaded', { name, server, tool, error: text, path: kept }),
  }
}

const isDone = (doc: Attachment): boolean =>
  !!doc.processed &&
  !!(doc.id || (doc.injectionMode && doc.injectionMode !== 'embeddings'))

export const processAttachmentsForSend = async (
  options: AttachmentProcessingOptions
): Promise<AttachmentProcessingResult> => {
  const {
    threadId,
    projectId,
    serviceHub,
    contextThreshold,
    parsePreference,
    updateAttachmentProcessing,
    onIngestProgress,
  } = options

  const attachments = await withKinds(options.attachments, serviceHub)
  const processedAttachments: Attachment[] = []
  let hasEmbeddedDocuments = false

  const imagesToProcess = attachments.filter(
    (img) => img.type === 'image' && !(img.processed && img.id)
  )
  const documentsToProcess = attachments.filter(
    (doc) =>
      doc.type === 'document' && !isDone(doc)
  )
  const ingestTotal = imagesToProcess.length + documentsToProcess.length
  let ingestCompleted = 0
  const bumpIngest = () => {
    if (!onIngestProgress || ingestTotal <= 0) return
    ingestCompleted += 1
    onIngestProgress({
      completed: Math.min(ingestCompleted, ingestTotal),
      total: ingestTotal,
    })
  }
  if (onIngestProgress && ingestTotal > 0) {
    onIngestProgress({ completed: 0, total: ingestTotal })
  }
  const effectiveContextThreshold =
    typeof contextThreshold === 'number' &&
    Number.isFinite(contextThreshold) &&
    contextThreshold > 0
      ? contextThreshold
      : undefined
  // One budget for the whole send: each document that fits alone could still
  // overflow the window together with the others inlined before it.
  let remainingInlineBudget = effectiveContextThreshold ?? 0
  const notifyUpdate = (
    ...args: Parameters<
      NonNullable<AttachmentProcessingOptions['updateAttachmentProcessing']>
    >
  ) => updateAttachmentProcessing?.(...args)

  // Images: ingest before sending
  const images = attachments.filter((a) => a.type === 'image')
  if (images.length > 0) {
    for (const img of images) {
      try {
        if (img.processed && img.id) {
          processedAttachments.push(img)
          continue
        }

        notifyUpdate(img.name, 'processing')

        const res = await serviceHub.uploads().ingestImage(threadId, img)
        processedAttachments.push({
          ...img,
          id: res.id,
          processed: true,
          processing: false,
        })
        notifyUpdate(img.name, 'done', {
          id: res.id,
          processed: true,
          processing: false,
        })
        bumpIngest()
      } catch (err) {
        console.error(`Failed to ingest image ${img.name}:`, err)
        notifyUpdate(img.name, 'error')
        const desc = formatAttachmentError(err)
        toast.error('Failed to ingest image attachment', { description: desc })
        throw err instanceof Error ? err : new Error(desc)
      }
    }
  }

  const audios = attachments.filter((a) => a.type === 'audio')
  for (const aud of audios) {
    processedAttachments.push({
      ...aud,
      processed: true,
      processing: false,
    })
  }

  const videos = attachments.filter((a) => a.type === 'video')
  for (const vid of videos) {
    processedAttachments.push({
      ...vid,
      processed: true,
      processing: false,
    })
  }

  const documents = attachments.filter((a) => a.type === 'document')
  for (const doc of documents) {
    try {
      if (isDone(doc)) {
        hasEmbeddedDocuments =
          hasEmbeddedDocuments || (doc.injectionMode ?? 'embeddings') === 'embeddings'
        processedAttachments.push(doc)
        continue
      }

      notifyUpdate(doc.name, 'processing')

      const route = routeOf(doc, parsePreference, { threadId, projectId })

      if (route === 'copy' && chatShellMode(threadId) === 'disabled') {
        throw new Error(needsShell(doc.name))
      }
      const server = uploadServerOf(route)
      if (doc.path && (route === 'copy' || server !== undefined)) {
        const elsewhere: Partial<Attachment> = {
          processing: false,
          processed: true,
          ...(server === undefined
            ? await copied(doc.name, doc.path, threadId)
            : await uploaded(doc.name, doc.path, threadId, server, serviceHub)),
        }
        processedAttachments.push({ ...doc, ...elsewhere })
        notifyUpdate(doc.name, 'done', elsewhere)
        bumpIngest()
        continue
      }
      if (route === 'inline' && doc.isText === false) {
        throw new Error(notText(doc.name))
      }

      // 'prompt' documents carry the user's pick in parseMode, so reaching
      // here means no pick was recorded and the safe default applies.
      const decideBySize =
        route === 'auto' && effectiveContextThreshold !== undefined
      const wantsInline = route === 'inline' || decideBySize
      let targetMode: 'inline' | 'embeddings' = 'embeddings'
      let parsedContent: string | undefined

      if (wantsInline && doc.path) {
        try {
          parsedContent = await serviceHub
            .rag()
            .parseDocument?.(
              doc.path,
              doc.fileType,
              useAttachments.getState().convertLineEndings,
              useAttachments.getState().pdfCharacters
            )
        } catch (err) {
          // Whatever the user has chosen is what is done, or it is said that it cannot be.
          if (!decideBySize) throw err
          console.warn(`Failed to parse ${doc.name} for inline use`, err)
        }
      }

      if (parsedContent) {
        const tokens = estimateTokens(parsedContent)
        targetMode =
          !decideBySize || tokens <= remainingInlineBudget
            ? 'inline'
            : 'embeddings'
        if (targetMode === 'inline') remainingInlineBudget -= tokens
      }

      if (targetMode === 'inline' && parsedContent) {
        processedAttachments.push({
          ...doc,
          processing: false,
          processed: true,
          inlineContent: parsedContent,
          injectionMode: 'inline',
        })

        notifyUpdate(doc.name, 'done', {
          processing: false,
          processed: true,
          inlineContent: parsedContent,
          injectionMode: 'inline',
        })
        bumpIngest()
        continue
      }

      // Default: ingest as embeddings.
      notifyUpdate(doc.name, 'processing')

      const res = projectId
        ? await serviceHub.uploads().ingestFileAttachmentForProject(projectId, doc)
        : await serviceHub.uploads().ingestFileAttachment(threadId, doc)

      processedAttachments.push({
        ...doc,
        id: res.id,
        size: res.size ?? doc.size,
        chunkCount: res.chunkCount ?? doc.chunkCount,
        processing: false,
        processed: true,
        injectionMode: 'embeddings',
      })
      hasEmbeddedDocuments = true

      notifyUpdate(doc.name, 'done', {
        id: res.id,
        size: res.size ?? doc.size,
        chunkCount: res.chunkCount ?? doc.chunkCount,
        processing: false,
        processed: true,
        injectionMode: 'embeddings',
      })
      bumpIngest()
    } catch (err) {
      console.error(`Failed to ingest ${doc.name}:`, err)
      notifyUpdate(doc.name, 'error')
      const desc = formatAttachmentError(err)
      toast.error('Failed to attach files', { description: desc })
      throw err instanceof Error ? err : new Error(desc)
    }
  }

  return { processedAttachments, hasEmbeddedDocuments }
}
