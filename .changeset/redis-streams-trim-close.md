---
'@mastra/redis-streams': patch
---

Fixed `close()` hanging while Redis is unreachable. It now stops waiting for its subscriptions after a few seconds, so a process can shut down during an outage.
