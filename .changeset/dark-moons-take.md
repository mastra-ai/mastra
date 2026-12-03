---
'@mastra/redis-streams': patch
'@mastra/valkey-streams': patch
'@mastra/google-cloud-pubsub': patch
---

Updated the README usage example to set a shared server cache next to the pubsub. Agent runs keep their stream events and ownership record in the server cache, so every process needs the same one to observe and resume runs.
