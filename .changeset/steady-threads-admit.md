---
'@mastra/pg': patch
---

Improved the Postgres memory store so it can admit one run at a time per thread in a single transaction. The check covers runs on other servers that share the database, and it rejects stale or superseded runs. Admitting a run also takes the stored messages it starts with, so a cancel can no longer remove a message that a run has already started on. Agent runs do not use this yet.
