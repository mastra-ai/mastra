---
'@mastra/core': patch
---

Fixed `agent.listSuspendedRuns()` running out of memory when many large runs are suspended. Without a `threadId`, it now reads full snapshots one run at a time instead of up to 100 at once.
