---
'@mastra/core': patch
---

Fixed durable agents with observational memory dropping an earlier tool call and its result when a run continues after a client tool result. A continuation that only answers a stored turn is no longer flushed to memory before observational memory loads stored history, so the client outcome merges into the stored assistant message instead of overwriting it. A run that opens a new turn still flushes its input, so observational memory can observe the request.
