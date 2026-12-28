---
'@mastra/connect': minor
---

Added `ConnectClient.listOrganizationConnections()`, which lists the organization's shared connections, linked to a project or not, so an existing account can be offered for `linkConnection()` instead of signing in again.

```ts
const accounts = await connect.listOrganizationConnections({ providerKey: 'github' });
await connect.linkConnection(accounts[0].id);
```
