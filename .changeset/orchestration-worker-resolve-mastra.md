---
'@mastra/core': minor
---

`OrchestrationWorker` accepts a `resolveMastra(event)` option, so one worker can serve step events for many Mastra instances, such as one per tenant on a shared stream. The worker keeps one event processor per resolved instance, initializes that instance's durable agents before each event, and calls the returned `release()` once the event is handled. If the resolver returns `undefined`, the event is acked and dropped. If it throws, the event is nacked for redelivery.
