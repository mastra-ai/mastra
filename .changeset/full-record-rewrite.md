---
"@mastra/core": minor
"@mastra/platform": minor
"@mastra/pg": minor
"@mastra/libsql": minor
"@mastra/mysql": minor
"@mastra/mongodb": minor
---

Use `rewrite: true` with a versioned page edit and complete properties to switch a Knowledge page to the current schema revision or a different type in place. Importers can name allowed predecessor revisions and types with `rewriteFrom`. Ordinary edits keep their pinned definition.

Deferred declarations require rewrite support when they specify `rewriteFrom`. If every write fails while an importer restores its target folder, pages waiting for their text stay on the pending list.
