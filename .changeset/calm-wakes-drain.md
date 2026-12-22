---
'@mastra/core': patch
---

Fixed a message lost when `mastra.shutdown()` starts while `sendSignal()` is still waking a durable agent. Shutdown now waits, within `drainTimeout`, for that signal to be accepted and for the turn it started, so the message is answered and the thread is free for the next turn. This applies to durable agents that coordinate threads through memory storage. See [#31622](https://github.com/mastra-ai/mastra/issues/31622).
