---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added `vault.grants.links()` to list the active bindings that borrow a grant, oldest first. Use it to find and shut down workloads, such as servers an agent deployed, when you revoke the grant behind them. Links stay listed after the parent is revoked, until the borrowing grant itself is revoked.

```ts
await vault.grants.revoke({ orgId, projectId, agentId, grantId });

for (const link of await vault.grants.links({ orgId, grantId })) {
  if (link.target !== 'server') continue;
  // You chose this ID when binding the server, e.g. vault.getBinding({ bindingId: environmentId, ... })
  const server = await servers.findByBindingId(link.bindingId);
  if (server) await servers.stop(server.id);
}
```
