---
'@mastra/core': patch
---

Fixed agent runs hanging when a tool running as an awaited background task calls `suspend()` to ask for input. The run now pauses with a `tool-call-suspended` chunk, the same as an inline tool, and `resumeStream` hands the answer to the parked task and continues with its real result.
