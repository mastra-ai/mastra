---
'@mastra/core': patch
---

Fixed agent runs aborting with `part.output.value is not iterable` when a `beforeToolCall` hook blocks a workspace sandbox tool (such as `execute_command`) with a structured output like `{ blocked: true, message }`. The model now receives the block output as JSON and the run continues, and `TokenLimiterProcessor` no longer crashes on tool-result outputs it does not recognize.
