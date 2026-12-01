---
'@mastra/libsql': patch
---

Knowledge search on LibSQL now finds words written with a non-ASCII capital letter. Searching for "área", "возврат" or "über" used to miss pages and notes containing "Área", "Возврат" or "Über", because SQLite lowercases only ASCII letters. Each search word now matches any capital that lowercases to its letters, so LibSQL finds the same pages and notes as the in-memory store, without recursive pattern building that could exhaust the JavaScript call stack on long query words. Queries with more than three dotted-İ pairs retain all literal and mixed-case matches. One difference remains: a Greek "Σ" matches both "σ" and "ς" anywhere in a word, so a few extra Greek results can appear.
