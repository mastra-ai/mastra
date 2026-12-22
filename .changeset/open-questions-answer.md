---
'@mastra/core': patch
---

Fixed a message that was never answered when a durable agent with `autoResumeSuspendedTools` waited on a tool's `suspend()` and the server that ran it had stopped, for example after a deploy. For durable agents that coordinate threads through memory storage, `sendMessage()` and `queueMessage()` from a server that followed the thread now start the next turn, which answers the tool with the message.
