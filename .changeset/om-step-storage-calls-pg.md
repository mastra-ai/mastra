---
'@mastra/pg': patch
---

Observational memory writes the buffering flag and the pending token count in one statement when the record is current, instead of a transaction that locks the row first. A record replaced by a reflection still takes the locked path to its successor.
