/** The shareable page that shows how to connect an MCP client to this Factory. */
export function mcpSetupPath(factoryId: string): string {
  return `/factories/${factoryId}/mcp`;
}
