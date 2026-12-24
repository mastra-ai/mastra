---
'@mastra/mcp': patch
---

Fixed OAuth sign-in to MCP servers that don't support Client ID Metadata Documents. When you pass `clientMetadataUrl`, `MCPOAuthClientProvider` now falls back to dynamic client registration if the server offers it, and reuses the saved registration on later sign-ins.

`clientInformation()` is now async, and resolves to `undefined` until a client identity has been negotiated with the server. If you call it directly, pass the authorization server's issuer:

```ts
// Before
const { client_id } = provider.clientInformation();

// After
const client = await provider.clientInformation({ issuer: 'https://auth.example.com' });
const clientId = client?.client_id;
```
