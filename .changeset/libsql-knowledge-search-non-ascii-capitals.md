---
'@mastra/libsql': patch
---

Knowledge search on LibSQL now finds words written with a non-ASCII capital letter. Searching for "área", "возврат" or "über" used to miss pages and notes containing "Área", "Возврат" or "Über", because SQLite lowercases only ASCII letters. Each search word now matches any capital that lowercases to its letters, so LibSQL finds the same pages and notes as the in-memory store, for queries of any length. One difference remains: a Greek "Σ" matches both "σ" and "ς" anywhere in a word, so a few extra Greek results can appear.
