import { invoke } from '@tauri-apps/api/core'

/**
 * The text in a document. `convertLineEndings` makes every CRLF of a text file an LF;
 * without it, the text is what the file has. A PDF with less than `pdfCharacters`, not
 * counting spaces, is taken for a scan.
 */
export async function parseDocument(
  filePath: string,
  fileType: string,
  convertLineEndings = false,
  pdfCharacters?: number
): Promise<string> {
  return await invoke('plugin:rag|parse_document', {
    filePath,
    fileType,
    convertLineEndings,
    pdfCharacters,
  })
}

/** Whether a file is text in UTF-8 or UTF-16LE, told by its content. */
export async function isTextFile(filePath: string): Promise<boolean> {
  return await invoke('plugin:rag|is_text_file', { filePath })
}
