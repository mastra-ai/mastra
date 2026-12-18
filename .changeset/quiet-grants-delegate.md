---
'@mastra/pg': patch
'@mastra/libsql': patch
---

Vault grants now persist `delegateAgentId`, so a user's grant that was delegated to a single agent keeps that restriction after a restart.
