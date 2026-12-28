---
'@mastra/core': patch
'@mastra/platform': patch
'@mastra/pg': patch
'@mastra/libsql': patch
'@mastra/mysql': patch
'@mastra/mongodb': patch
---

Refused Knowledge page, note and sequence writes now carry a stable error ID, so you can tell them apart without matching message text. Messages are unchanged, so agents still read why a write was refused. The serialized error and the tracked exception carry the ID instead of the message, which keeps page text out of exported logs.

```ts
import { MastraError } from '@mastra/core/error';

try {
  await tools.knowledge_page.execute(input, context);
} catch (error) {
  if (error instanceof MastraError && error.id === 'KNOWLEDGE_PAGE_HAS_CHILDREN') {
    // Move or delete the child pages first.
  }
}
```
