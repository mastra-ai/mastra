---
'@mastra/valkey-streams': patch
---

`ValkeyStreamsPubSub` now reports its `maxDeliveryAttempts` (5 by default), so evented workflows retry a failing step up to that many deliveries before failing the run, instead of stopping at 3.
