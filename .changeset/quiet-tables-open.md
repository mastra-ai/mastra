---
'@mastra/pg': patch
---

Fixed opening a Knowledge that is already set up waiting for, or failing on, unrelated writes and long reads. Setup locked its tables even when it had nothing to add, so `init()` could fail with `PgKnowledgeSetupLockTimeoutError` on a busy database. Setup now checks which columns, indexes and constraints exist and runs only the statements it needs. A database that is missing something still waits for the lock.
