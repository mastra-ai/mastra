---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Knowledge importers now keep the note that holds a person's text when their page is left out of a source and then included again. Before, the importer's own earlier text replaced it.

Checking who edited the returning pages takes one query per save on PostgreSQL and LibSQL, through the new optional storage method `getPagesWrittenOnlyBy`. Storage adapters without it read each page's history instead.
