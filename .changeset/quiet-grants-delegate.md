---
'@mastra/pg': patch
'@mastra/libsql': patch
---

Vault grants now persist `delegateAgentId`, so a user's grant that was delegated to a single agent keeps that restriction after a restart. Existing Vault grant tables get the new column automatically on `init()`; no manual migration is needed.
