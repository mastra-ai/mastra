---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added `deleteAllStates({ threadId })` to thread state storage, so deleting a thread removes every kind of state it has (tasks, goals, workspace reads and any other type). Deleting a thread from an agent controller without a configured Memory now clears that state too.
