---
'@mastra/pg': patch
---

Improved the Postgres memory store so it can admit one run at a time per thread in a single transaction. The check covers runs on other servers that share the database, and it rejects stale or superseded runs. Agent runs do not use this yet.
