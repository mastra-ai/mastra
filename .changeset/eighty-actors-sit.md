---
'@mastra/core': patch
---

Run scheduled workflow starts on the Mastra instance that claimed the fire when it has active workflow workers, even when multiple instances share a pubsub. Scheduler-only instances still publish to the shared workflow topic for another worker to execute.
