---
'@mastra/mcp': minor
---

Added a `subscriptions` option to `MCPServer`. Set it to `false` behind a gateway or serverless host that ends long-lived streams. The server then stops offering list-changed and resource-updated notifications, so clients don't hold a `subscriptions/listen` stream open. Tool calls still stream progress and logs.

```ts
const server = new MCPServer({
  id: 'my-server',
  name: 'My Server',
  version: '1.0.0',
  tools: { weatherTool },
  subscriptions: false,
});
```
