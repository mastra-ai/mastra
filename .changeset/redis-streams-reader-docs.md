---
'@mastra/redis-streams': patch
---

Corrected the `client` option docs: the pubsub opens one blocking reader per fan-out topic per process (shared by later subscribers to that topic) and one per grouped subscription, not one per subscription.
