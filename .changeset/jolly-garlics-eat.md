---
'@mastra/client-js': patch
---

`factory.boardCatalog()` now returns `agents`, the agents a board phase may name with the default agent first, and the `agentId` of each working phase. Both are absent from a server older than phase agents.

```ts
const { boards, agents } = await client.getFactory('fp-1').boardCatalog();
```
