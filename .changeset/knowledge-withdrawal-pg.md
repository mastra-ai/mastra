---
'@mastra/pg': patch
---

Added transactional storage for Knowledge withdrawal records in PostgreSQL. Assigning a parent to an existing scope now increments its version so earlier receipts no longer match.
