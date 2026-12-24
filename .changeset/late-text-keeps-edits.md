---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added storage support for filling an imported page's text after the page was saved, without overwriting text someone saved in the meantime. This prepares for a later importer feature; no importer uses it yet.

Knowledge importer storage gained three optional, experimental methods: `declarePageFills`, `lockPageFills` and `listPageFills`. PostgreSQL and LibSQL need the page fills table for them. Without the table, pages save and delete as before.
