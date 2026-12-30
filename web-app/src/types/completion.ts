/**
 * MCP Tool schema
 * This schema defines the structure of an MCP tool.
 */
export type MCPTool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  server: string
  /** What the server says of the tool beyond that. */
  _meta?: Record<string, unknown>
}
