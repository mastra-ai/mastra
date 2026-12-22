---
'@mastra/core': minor
---

Added `@mastra/core/llm/model-order`, a browser-safe entry with the order every Mastra model picker now uses. Use it to list models newest first in your own UI:

```ts
import { compareNewestModels } from '@mastra/core/llm/model-order';

models.toSorted(compareNewestModels);
```

Models without a release date come after dated ones, with the newest version of each family first.
