---
'@mastra/client-js': patch
---

`factory.boardCatalog()` now returns `agents`, the agents a board phase may name with the default agent first. It is absent from a server older than phase agents.

```ts
const { boards, agents } = await client.getFactory('fp-1').boardCatalog();
```
