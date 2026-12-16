---
'@mastra/factory': patch
---

Integrations that can't extend `PlatformConnectIntegration` (for example because they already extend another base class) can now get the same Connect event routing, reconcile worker and connection helpers by composing them around a `PlatformConnectBinding`. Existing Platform integrations behave exactly as before.

```ts
import { connectEventRoute, connectReconcileWorkers } from '@mastra/factory/integrations/platform/foundation';

class MyIntegration extends SomeOtherBase {
  // Starts boot linking and returns the reconcile worker, which Factory runs with the integration's workers.
  workers(ctx: IntegrationContext) {
    return connectReconcileWorkers({
      binding: this.binding,
      ctx,
      integrationId: this.id,
      reconcile: this.reconcile(ctx),
      intervalMs: 60 * 60_000,
    });
  }

  // The route the shared Connect event poller hands this integration's connection events to.
  connectEventRoute(ctx: IntegrationContext) {
    return connectEventRoute({
      binding: this.binding,
      handle: event => this.handleEvent(event, ctx),
      reconcile: () => this.requestReconcile(),
    });
  }
}
```
