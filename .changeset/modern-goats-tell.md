---
'@mastra/client-js': patch
---

`factory.boardCatalog()` now returns `modelPacks`, the model packs a board phase may name, and `defaultModelPackId`. Working phases carry their `modelPackId`. The pack list is empty where the project's runs use each person's own packs, and absent from a server that serves no phase packs.

```ts
const { modelPacks, defaultModelPackId } = await client.getFactory('fp-1').boardCatalog();
```
