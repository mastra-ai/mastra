---
'@mastra/libsql': patch
---

Fixed `updateWorkflowResults` and `updateWorkflowState` holding the database write lock while the client read the snapshot, merged it and sent it back. On a remote database such as Turso, a slow or interrupted client could block every other write for as long as those round trips took. Both now read and merge without a transaction, then save with one conditional write that retries if another write changed the run in between. Concurrent step results, `expectedStatus` checks and run ownership are still respected.
