---
'@mastra/core': patch
'@mastra/redis-streams': patch
'@mastra/valkey-streams': patch
---

Expose an opt-in workflow terminal callback before finish publication and snapshot cleanup. Redis Streams and Valkey Streams retry configured terminal event types beyond their normal delivery limit.
