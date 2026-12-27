---
'@mastra/core': patch
---

Keep resumed streams on the original thread when a tool is approved or declined from another thread. New streams wait for the resumed run to finish or suspend again. A tool can still await a nested stream on its own thread without blocking itself.
