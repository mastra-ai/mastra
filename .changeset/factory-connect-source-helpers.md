---
'@mastra/factory': patch
---

Integrations that can't extend `PlatformConnectIntegration` (for example because they already extend another base class) can now get the same Connect event routing, reconcile worker and connection helpers by composing them around a `PlatformConnectBinding`. Existing Platform integrations behave exactly as before.

```ts
import { connectEventRoute, connectReconcileWorkers } from '@mastra/factory/integrations/platform/foundation';

const route = connectEventRoute({ binding, handle: event => handleEvent(event), reconcile: () => requestReconcile() });
```
