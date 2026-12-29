---
'@mastra/redis-streams': patch
'@mastra/valkey-streams': patch
---

Fixed subscribers sometimes missing an event published right after `clearTopic()`.
