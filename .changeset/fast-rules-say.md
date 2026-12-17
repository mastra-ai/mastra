---
'@mastra/client-js': minor
---

Added an `actions` option to `factory.auditEvents()`. It keeps only the audit events of those actions.

```ts
const page = await client.getFactory(projectId).auditEvents({ actions: ['factory.run.started'], limit: 200 });
```
