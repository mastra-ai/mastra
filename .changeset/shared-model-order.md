---
'@mastra/core': minor
---

Added `@mastra/core/llm/model-order`, a browser-safe entry with the order every Mastra model picker now uses. Use it to list models newest first in your own UI:

```ts
import { newestFirst } from '@mastra/core/llm/model-order';

newestFirst(models);
```

A model without a release date comes first when its version is higher than its family's latest dated model, since it is too new to have a date yet. Other undated models come last, with the newest version of each family first.
