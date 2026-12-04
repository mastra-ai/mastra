---
'@mastra/mcp': minor
---

Added experimental MCP Server Card support to `MCPServer`. Clients and registries can read a server's name, version, endpoint URL, and supported protocol versions before connecting. Set `serverCard` to serve the card at `<httpPath>/server-card`, or call `getServerCard()` to serve it from your own framework.

```typescript
const server = new MCPServer({
  id: 'weather',
  name: 'Weather',
  version: '1.0.0',
  tools: { getForecast },
  serverCard: { name: 'com.example/weather', url: 'https://mcp.example.com/mcp' },
});
```
