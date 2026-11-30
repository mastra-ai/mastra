---
'@mastra/core': patch
---

Fixed Knowledge imports getting stuck on an item whose description is longer than a page allows (100 tokens). Before, the whole batch failed and every later run stopped at the same item. Now that item is refused as `invalid` in the run receipt, and the rest of the batch saves.

```ts
const receipt = await knowledge.importers.run('docs');
// receipt.refused → [{ sourceId: 'long-page', reason: 'invalid' }]
```
