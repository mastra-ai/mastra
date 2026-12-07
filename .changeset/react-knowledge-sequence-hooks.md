---
'@mastra/react': minor
---

Added `@mastra/react/hooks/knowledge` with hooks for reading Knowledge sequence pages, so any host can show a sequence's items without depending on Studio.

```tsx
import { useKnowledgeSequence, useKnowledgeSequencePreviews } from '@mastra/react/hooks/knowledge';

// The first page and each later page by cursor; only the first page polls.
const pages = useKnowledgeSequence({
  knowledgeKey: 'main',
  pageId,
  requests: [{}, { cursor }],
  refetchInterval: 5_000,
});

// The first 5 live items of each sequence, for short previews.
const previews = useKnowledgeSequencePreviews({ knowledgeKey: 'main', pageIds, limit: 5 });
```
