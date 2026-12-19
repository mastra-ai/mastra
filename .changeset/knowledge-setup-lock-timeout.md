---
'@mastra/pg': patch
---

Bound PostgreSQL lock waits during Knowledge setup. Each lock waits up to two seconds by default. Set `knowledgeSetupLockTimeoutMs` to change that limit. After three attempts, setup throws `PgKnowledgeSetupLockTimeoutError` with the blocked table name.
