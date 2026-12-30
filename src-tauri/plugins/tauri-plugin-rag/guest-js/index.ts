import { invoke } from '@tauri-apps/api/core'

export async function parseDocument(filePath: string, fileType: string): Promise<string> {
  // Send both snake_case and camelCase for compatibility across runtimes/builds
  return await invoke('plugin:rag|parse_document', { filePath, fileType })
}

/** Whether a file is text in UTF-8 or UTF-16LE, told by its content. */
export async function isTextFile(filePath: string): Promise<boolean> {
  return await invoke('plugin:rag|is_text_file', { filePath })
}
