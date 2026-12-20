---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added `vault.grants.links()` to list the active bindings that borrow a grant. Use it to find and shut down workloads, such as servers an agent deployed, when you revoke the grant behind them.

```ts
const links = await vault.grants.links({ orgId, grantId });
for (const link of links) await stopServer(link.environmentId);
```
