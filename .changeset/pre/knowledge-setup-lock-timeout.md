---
'@mastra/pg': minor
---

Bound PostgreSQL lock waits during Knowledge setup. Each lock waits up to two seconds by default. Set `knowledgeSetupLockTimeoutMs` to change that limit. Setup retries the whole transaction after a lock timeout or deadlock. After three failed attempts, setup throws `PgKnowledgeSetupLockTimeoutError` with the blocked table name.
