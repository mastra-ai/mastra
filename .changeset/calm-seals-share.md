---
'@mastra/core': patch
---

Fixed durable agents recording a tool call with empty arguments when the model hit its output limit partway through a tool call while producing structured output. The run now fails with the truncation error and neither the stream nor the saved thread contains the unfinished tool call, matching regular agents.
