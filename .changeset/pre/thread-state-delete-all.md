---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added `deleteAllStates({ threadId })` to thread state storage, so deleting a thread removes every kind of state it has (tasks, goals, workspace reads and any other type) on the in-memory, PostgreSQL and libSQL stores. Custom thread state adapters that don't override `deleteAllStates` fall back to clearing only tasks and goals; override it to clear every type. Deleting a thread from an agent controller without a configured Memory now clears that state too, and a failed cleanup leaves the thread in place so the delete can be retried.
