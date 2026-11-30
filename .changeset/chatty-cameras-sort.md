---
'@mastra/inngest': patch
'@mastra/core': patch
---

Fixed AgentController failing to find the owning agent when a suspended tool call is answered before a durable engine has saved the suspended run. See [#29038](https://github.com/mastra-ai/mastra/issues/29038).
