---
'@mastra/server': minor
---

Added an experimental MCP Server Card to the built-in MCP endpoint. `GET /api/mcp/server-card` returns public metadata (name, version, endpoint URL, supported protocol versions) without auth, so clients and registries can discover the server before connecting. Set `server.mcp.card` to change its fields, or `false` to stop serving it. An invalid `server.mcp.card` value stops the server at startup with an error naming the field. The card answers its own CORS preflight.

```typescript
export const mastra = new Mastra({
  server: {
    mcp: {
      card: { name: 'com.example/assistant', url: 'https://my-app.example.com/api/mcp' },
    },
  },
});
```
