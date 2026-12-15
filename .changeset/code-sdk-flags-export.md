---
'@mastra/code-sdk': patch
---

Added a lightweight export for formatting headless command help, so callers can display it without loading the full headless runtime.

```ts
import { formatHeadlessUsageSections } from '@mastra/code-sdk/headless/flags';

console.log(formatHeadlessUsageSections());
```
