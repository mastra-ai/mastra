---
'@mastra/core': patch
---

Fixed durable agents with observational memory dropping an earlier tool call and its result when a run continues after a client tool result. The run input is no longer flushed to memory before observational memory loads stored history, so the client outcome merges into the stored assistant message instead of overwriting it.
