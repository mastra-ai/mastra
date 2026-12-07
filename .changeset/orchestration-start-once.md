---
'@mastra/core': patch
---

Fixed `OrchestrationWorker.start()` subscribing to PubSub more than once when called concurrently. Concurrent calls now share a single start, and `stop()` waits for an in-flight start before shutting down.
