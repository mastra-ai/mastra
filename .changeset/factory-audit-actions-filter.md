---
'@mastra/client-js': minor
---

`auditEvents()` on a Factory resource now takes `actions`, so you can read one kind of event without paging through the rest:

```ts
const page = await client.getFactory(factoryProjectId).auditEvents({ actions: ['factory.run.started'], limit: 200 });
```
