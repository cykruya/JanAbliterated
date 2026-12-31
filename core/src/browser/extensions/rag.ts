import { BaseExtension, ExtensionTypeEnum } from '../extension'
import type { MCPTool, MCPToolCallResult } from '../../types'
import type { AttachmentFileInfo } from './vector-db'

export interface AttachmentInput {
  path: string
  name?: string
  type?: string
  size?: number
}

export interface IngestAttachmentsResult {
  filesProcessed: number
  chunksInserted: number
  files: AttachmentFileInfo[]
}

export const RAG_INTERNAL_SERVER = 'rag-internal'

/**
 * RAG extension base: exposes RAG tools and orchestration API.
 */
export abstract class RAGExtension extends BaseExtension {
  type(): ExtensionTypeEnum | undefined {
    return ExtensionTypeEnum.RAG
  }

  abstract getTools(): Promise<MCPTool[]>
  /**
   * Lightweight list of tool names for quick routing/lookup.
   */
  abstract getToolNames(): Promise<string[]>
  abstract callTool(toolName: string, args: Record<string, unknown>): Promise<MCPToolCallResult>

  abstract ingestAttachments(threadId: string, files: AttachmentInput[]): Promise<IngestAttachmentsResult>

  /**
   * Ingest files for a project-level collection (shared across all threads in the project)
   */
  abstract ingestAttachmentsForProject(projectId: string, files: AttachmentInput[]): Promise<IngestAttachmentsResult>

  /**
   * Whether a file is text in UTF-8 or UTF-16LE, by its content.
   */
  abstract isTextFile(path: string): Promise<boolean>

  /**
   * Parse a document into plain text for inline ingestion or preprocessing.
   * Of a text file, `convertLineEndings` makes every CRLF an LF. A PDF with less than
   * `pdfCharacters`, not counting spaces, is taken for a scan.
   */
  abstract parseDocument(
    path: string,
    type?: string,
    convertLineEndings?: boolean,
    pdfCharacters?: number
  ): Promise<string>

  /**
   * Embed a batch of texts using the configured embedding model.
   * Returns one vector per input in input order.
   */
  abstract embed(texts: string[]): Promise<number[][]>
}
