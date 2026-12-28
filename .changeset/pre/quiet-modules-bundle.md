---
'@mastra/deployer': minor
---

Added `bundleModule()` to `@mastra/deployer/build`. It bundles one TypeScript module and its imports without running it.

```ts
import { bundleModule } from '@mastra/deployer/build';

const path = await bundleModule('/app/src/settings.ts', '/app/.mastra/settings');
```
