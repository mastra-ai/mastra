---
'@mastra/core': patch
---

Plain agents keep resumed streams on the original thread when a tool is approved or declined from another thread. Outside streams wait for the resumed run to finish or suspend again. A stream started by an executing tool on its own thread runs alongside the parent, even if the tool does not await it. If the parent has already finished when the stream registers, the stream waits like any other call. This lets a tool await a nested stream without blocking itself.
