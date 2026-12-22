---
'@mastra/core': patch
---

Fixed `OrchestrationWorker` continuing to execute newly submitted workflows after `stopWorkers()` succeeded. If a previous stop failed before the pubsub subscription was removed, the worker was still marked as stopped, so later stops skipped the leftover subscription. A failed stop now leaves the worker running, and retrying `stopWorkers()` removes the subscription.
