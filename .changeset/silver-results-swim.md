---
'@mastra/core': patch
---

Fixed tools on durable agents not being able to save the current conversation before reading it. `context.agent.flushMessages()` is now available to tools on durable, evented and Inngest agents, so tools that fork or export the thread see the tool call they run in. A failed save now rejects instead of being silently skipped. Fixes [#33165](https://github.com/mastra-ai/mastra/issues/33165).
