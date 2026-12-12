---
'@mastra/mcp': minor
---

Added `omitToolSchemaDialect` to `MCPServer`. Set it to `true` to leave the `$schema` key off the tool input and output schemas your server lists, for MCP clients that reject that key. The default is unchanged.

```typescript
const server = new MCPServer({
  id: 'my-server',
  name: 'My Server',
  version: '1.0.0',
  tools: { weatherTool },
  omitToolSchemaDialect: true,
});
```
