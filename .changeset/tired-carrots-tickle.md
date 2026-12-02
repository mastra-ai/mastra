---
'@mastra/core': minor
'@mastra/deployer': patch
---

Added the `server.mcp.card` option for the built-in MCP endpoint's Server Card. The card is readable from any origin, whatever `server.cors` allows.

```typescript
export const mastra = new Mastra({
  server: {
    mcp: {
      card: { name: 'com.example/assistant', url: 'https://api.example.com/api/mcp' },
    },
  },
});
```
