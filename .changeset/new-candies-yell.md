---
'@mastra/evals': patch
---

Fixed Vitest failing to start with "Vitest failed to access its internal state" when `vitest.config.ts` imports `MastraEvalsReporter`. Import the reporter from the new `@mastra/evals/vitest/reporter` entry, which works on Vitest 3 and in CommonJS projects.

```ts title="vitest.config.ts"
import { MastraEvalsReporter } from '@mastra/evals/vitest/reporter';
```
