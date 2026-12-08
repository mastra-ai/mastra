---
'@mastra/mongodb': patch
'@mastra/mysql': patch
---

Exposed empty item-link reads through the public Knowledge store. These adapters do not store timelines. The reads return no links for a valid `limit` and refuse out-of-range limits, like the other stores.

```ts
import { readKnowledgeItemLinks } from '@mastra/core/knowledge';

// On MongoDB or MySQL every item reads with no links in either direction.
const links = await readKnowledgeItemLinks(await knowledge.getStorage(), {
  pageId: timelinePageId,
  itemIds: [itemId],
  read: await knowledge.readScopeFor(principals),
});
```
