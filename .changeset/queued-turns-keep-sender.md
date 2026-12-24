---
'@mastra/core': patch
---

Fixed an important bug where a message queued with `queueMessage()` or `queueSignal()` on a [durable agent on shared storage](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-shared-storage) could run with another user's permissions. Each queued message now starts its own run, as its sender. Fixes [#32782](https://github.com/mastra-ai/mastra/issues/32782) and [#25778](https://github.com/mastra-ai/mastra/issues/25778).

- Queued messages are stored before they are accepted, so they survive a crash. The sender's auth token is never stored.
- Calling `queueSignal()` again with the same signal `id` returns the `runId` of the first call instead of answering twice.
- On these agents, a message queued without `ifIdle.streamOptions` no longer inherits the request context of the running turn. Pass `requestContext` if it needs one.
- `accepted.runId` is now always the run that answers the message. Behind another server's run, it used to be that run.
- When you upgrade, stop the old processes before new ones queue messages. An old process can still add a stored message to another run.
