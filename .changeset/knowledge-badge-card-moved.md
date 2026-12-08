---
'@mastra/playground-ui': minor
---

`KNOWLEDGE_TOOLS`, `knowledgeCard` and the `KnowledgeCard` type are no longer exported from `@mastra/playground-ui/domains/chat/tools/badges/knowledge-tool-badge`. That module now exports only `KnowledgeToolBadge` and its `KnowledgeToolBadgeProps` type. Import the other three from `@mastra/playground-ui/domains/chat/knowledge`, which already exported them.

```ts
// Before
import { KNOWLEDGE_TOOLS, knowledgeCard } from '@mastra/playground-ui/domains/chat/tools/badges/knowledge-tool-badge';

// After
import { KNOWLEDGE_TOOLS, knowledgeCard } from '@mastra/playground-ui/domains/chat/knowledge';
```
