---
'@mastra/core': patch
---

Fixed duplicate replies from channel agents running on several servers behind a load balancer. When Slack sends two events for the same message and they reach different servers, only one server now runs the agent. This needs a pubsub every server shares that supports leases, such as `@mastra/redis-streams`. With the default in-memory pubsub, each server keeps deduplicating on its own; a pubsub that can't lease at all also logs a warning at startup. Fixes #18877.

Channel agents on several servers also share modal context, thread and channel state, and button callbacks through the Mastra server cache, so a modal opened on one server can be submitted on another. Set `cache` on Mastra to a shared cache such as `RedisServerCache`, together with a shared pubsub so one-time button callbacks can't fire twice; with the default in-memory cache, each server keeps its own.

Subscribing to or unsubscribing from a channel thread no longer rolls back thread metadata written at the same time, such as the records `reply_in_thread` keeps to avoid posting a reply twice.
