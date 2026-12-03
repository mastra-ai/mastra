---
'@mastra/core': patch
---

Fixed durable agent tool calls that run on a different server from the model step that made them. A tool an input processor added for that step, which the other server can't rebuild, now fails with `DURABLE_AGENT_STEP_TOOL_UNAVAILABLE` naming the processor instead of `Tool "<name>" not found`; the model still sees the error and the run continues. The other server also no longer runs a tool the model wasn't offered for that step.
