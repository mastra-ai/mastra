---
'@mastra/inngest': patch
'@mastra/core': patch
---

Fixed answering a suspended tool call from an AgentController session backed by an Inngest durable agent. The resume now continues the original Inngest run instead of failing, including when the answer arrives before the suspended run is saved. See [#29038](https://github.com/mastra-ai/mastra/issues/29038).

`@mastra/inngest` now requires `@mastra/core >=1.87.0-alpha.13 <2.0.0-0`. Half of this fix lives in core, and `@mastra/inngest`'s types import `SuspendedRunVisibilityWaiter` from `@mastra/core/agent`, which this release adds. Upgrade `@mastra/core` together with `@mastra/inngest`.
