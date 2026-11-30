---
'@mastra/inngest': patch
'@mastra/core': patch
---

Fixed answering a suspended tool call from an AgentController session backed by an Inngest durable agent. The resume now continues the original Inngest run instead of failing, including when the answer arrives before the suspended run is saved. See [#29038](https://github.com/mastra-ai/mastra/issues/29038).
