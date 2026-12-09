---
'@mastra/deployer-cloud': patch
---

Upgraded the `redis` client used to ship build logs to version 6, which fixes replies being matched to the wrong command after the connection to Redis was reset.
