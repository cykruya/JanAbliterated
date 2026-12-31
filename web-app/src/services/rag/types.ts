import { MCPTool } from '@janhq/core'
import type { MCPToolCallResult } from '@janhq/core'

export interface RAGService {
  // Return tools exposed by RAG-related extensions (e.g., retrieval, list_attachments)
  getTools(): Promise<MCPTool[]>
  // Execute a RAG tool call (retrieve, list_attachments)
  callTool(args: {
    toolName: string
    arguments: object
    threadId?: string
    projectId?: string
    scope: 'project' | 'thread'
  }): Promise<MCPToolCallResult>
  // Convenience: return tool names for routing
  getToolNames(): Promise<string[]>
  // Whether a file is text, by its content; rejects if it cannot be read
  isTextFile: (path: string) => Promise<boolean>
  // Parse a document to text for inline injection decisions. Of a text file,
  // `convertLineEndings` makes every CRLF an LF. A PDF with less than `pdfCharacters` is a scan.
  parseDocument?: (
    path: string,
    type?: string,
    convertLineEndings?: boolean,
    pdfCharacters?: number
  ) => Promise<string>
  // Embed a batch of texts using the configured embedding model
  embed?: (texts: string[]) => Promise<number[][]>
}
