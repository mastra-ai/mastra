---
'@mastra/core': minor
---

Added support for access rules on a specific Knowledge child scope. Declare the child on the scope pattern, then use the same child name under a concrete address to add rules for just that child.

```ts
import type { KnowledgeScopeDeclarations } from '@mastra/core/knowledge';

const scopes: KnowledgeScopeDeclarations = {
  'agent:$agentId': {},
  'org:$orgId': { children: [{ name: 'releases' }] },
  'org:acme': {
    children: [{ name: 'releases', access: [{ principal: 'agent:publisher', role: 'editor' }] }],
  },
};
```
