---
'@mastra/valkey-streams': patch
---

Fixed two ways an evented workflow step could be lost in Valkey, leaving its run `running` forever.

**Trimming kept only the newest entries.** `maxStreamLength` trimmed `workflows` and `workflows-finish` without checking whether a worker was still running a step or had not read it yet. On the topics in `deleteAcknowledgedTopics`, trimming now never removes an entry a consumer group still needs. Such a stream can grow past `maxStreamLength` while workers catch up, and a warning with its length is logged at most once a minute. Subscribers without a `group` don't hold back trimming. Other topics trim as before.

**A worker that lost a step could still acknowledge it.** When a worker stalled and another worker took over its step, the stalled worker's late `ack` still removed the step from the worker now running it. Now only the worker that holds a step can acknowledge it, and a late `ack` or `nack` does nothing.

Deprecated `inFlightTimeoutMs`. It redelivers an event while its handler may still be running, so the handler and the redelivery run at the same time. Setting it above `0` now logs a warning; its behavior is unchanged. Renew long-running handlers with `extend` instead, and rely on reclaim (`reclaimIdleMs`) to redeliver the events of a worker that stopped.

A `group` named like `__fanout-<uuid>` is now refused, because that shape is reserved for subscriptions without a group.
