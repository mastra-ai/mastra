---
'@mastra/core': patch
---

Fixed duplicate replies from channel agents running on several servers behind a load balancer. When Slack sends two events for the same message and they reach different servers, only one server now runs the agent. This works when your Mastra pubsub supports leases, such as `@mastra/redis-streams`; otherwise Mastra logs a warning at startup and keeps deduplicating per server. Fixes #18877.

Channel agents on several servers also share modal context, thread and channel state, and button callbacks through the Mastra server cache, so a modal opened on one server can be submitted on another. Set `cache` on Mastra to a shared cache such as `RedisServerCache`; with the default in-memory cache, each server keeps its own.
