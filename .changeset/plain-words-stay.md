---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Fixed Knowledge writes whose text contains a NUL character. LibSQL saved the text without everything after that character, and PostgreSQL failed with a database error that didn't name the field. Both now refuse the write with an error that names the field. This covers pages, notes, scopes, links and pins, including their author and position. `upsertPage()`, `addNote()`, `updateNote()` and the agent tools refuse it before they create any scope or parent page.

An importer run that saves such text in its state now fails and keeps its earlier state. PostgreSQL also names the field for timeline and list items, and reads such a path or scope as not found.
