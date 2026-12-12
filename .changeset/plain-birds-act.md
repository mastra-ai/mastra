---
'@mastra/core': minor
---

Added `formatTokens` to `@mastra/core/memory/om-events`, so a client that shows Observational Memory progress can format token counts the same way Mastra Code does, without importing channel code.

```ts
import { formatTokens } from '@mastra/core/memory/om-events';

formatTokens(8200); // '8.2k'
formatTokens(12000); // '12k'
```
