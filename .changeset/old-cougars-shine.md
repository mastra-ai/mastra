---
'@mastra/core': patch
---

Preserve the output of completed evented workflow sleeps so time travel to the next step reuses its original input. Fixes #30008.
