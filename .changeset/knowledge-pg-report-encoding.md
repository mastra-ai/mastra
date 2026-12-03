---
'@mastra/pg': patch
---

Keep valid sequence items in an importer flush when another item contains text PostgreSQL cannot store. Report mode refuses NUL characters and lone surrogates in JSON per item, then plans later items without the refused mutation. Default throw mode still rolls back the batch.
