---
'@mastra/psychoscript': patch
---

Fixed a nested approval inside `execute` that needed two approvals. With a streaming model, the first `approveToolCall()` asked for the same approval again and the tool only ran on the second one. One approval now runs the nested call and continues the program, also when a supervisor approves a sub-agent's paused call. Fixes [#32731](https://github.com/mastra-ai/mastra/issues/32731).
