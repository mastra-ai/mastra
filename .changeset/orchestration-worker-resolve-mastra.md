---
'@mastra/core': minor
---

`OrchestrationWorker` accepts a `resolveMastra(event)` option, so one worker can serve step events for many Mastra instances, such as one per tenant on a shared stream. The worker keeps one event processor per resolved instance, prepares that instance before each event (registering its durable agents and, for experiment runs, the experiment workflow), and calls the returned `release()` once the event is acked or nacked. The delivery's lease is renewed from receipt, so a slow resolver does not let another worker take the event. If the resolver returns `undefined`, the event is acked and dropped. If it or the preparation throws, the event is nacked for redelivery.

```ts
import { OrchestrationWorker } from '@mastra/core/worker';

const worker = new OrchestrationWorker({
  resolveMastra: async event => {
    const tenantId = event.data?.tenantId; // routing data your publisher adds
    if (!tenantId) return undefined; // no instance can run it: ack and drop
    const { mastra, done } = await tenants.acquire(tenantId);
    return { mastra, release: done };
  },
});
```
