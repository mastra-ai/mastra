---
'@mastra/core': patch
---

Plain agents now resume approved or declined tools on the saved thread and resource, even when the caller supplies another thread. Outside streams wait while the resumed run is active. An approved tool can still call its own agent on the same thread.
