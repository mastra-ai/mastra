---
'@mastra/libsql': patch
---

Knowledge search on LibSQL now finds words written with a non-ASCII capital letter. Searching for "área", "возврат" or "über" used to miss pages and notes containing "Área", "Возврат" or "Über", because SQLite lowercases only ASCII letters. LibSQL now lowercases page names, descriptions, bodies and notes the same way the in-memory store does. One difference remains: a word-final Greek "Σ" is matched as "σ", not "ς".
