---
'@mastra/factory': patch
---

Fixed followers of a Factory session getting the same run-end report twice when Factory runs as several processes. This needs a shared pubsub with leases, such as Redis Streams.
