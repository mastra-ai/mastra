---
'@mastra/core': patch
---

Added a browser-safe `@mastra/core/storage/trace-query-text` import for `normalizeTraceQueryText`. Browser apps can now normalize trace search text the same way Core storage does, without bundling server-only code.

```ts
import { normalizeTraceQueryText } from '@mastra/core/storage/trace-query-text';

normalizeTraceQueryText('This answer is INCORRECT.'); // 'this answer is incorrect'
```

The existing `@mastra/core/storage` import of `normalizeTraceQueryText` is unchanged.
