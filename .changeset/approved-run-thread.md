---
'@mastra/core': patch
---

Plain agents keep resumed streams on the original thread when a tool is approved or declined from another thread. Outside streams wait for the resumed run to finish or suspend again. A stream started by a plain agent’s tool on its own thread can run alongside the parent, even if the tool does not await it. Outside turns wait for both streams. A nested stream that reaches the thread after its parent finishes waits like any other call. This lets a tool await a nested stream without blocking itself.
