---
'@mastra/core': patch
---

Fixed messages queued with `queueMessage()` or `queueSignal()` running as the wrong user on [durable agents on shared storage](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-shared-storage). A queued message could run with the request context of the previous run, or of the person who approved it. Each message now starts its own turn with the `ifIdle.streamOptions` its sender passed. Fixes [#32782](https://github.com/mastra-ai/mastra/issues/32782) and [#25778](https://github.com/mastra-ai/mastra/issues/25778).

- Queued messages are stored before they are accepted, so they survive a crash and any server can answer them.
- Calling `queueSignal()` again with the same signal `id` returns the `runId` of the first call. Before, the retry could be answered a second time.
- A message queued without `ifIdle.streamOptions` no longer inherits the request context of the running turn. Pass `requestContext` if the turn needs it.
- The sender's auth token is never stored. A server that never saw the request looks the user up again with `getUser()` of your auth provider, so the turn has the access the user has by then.
- With FGA, a sender who may not run the agent is told when they queue the message.
