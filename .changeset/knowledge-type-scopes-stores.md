---
'@mastra/pg': minor
'@mastra/libsql': minor
---

Knowledge sequence reads now hide item types that a scope's `typeScopes` guards from readers who can't read the guard scope. Item lists, search, single-item reads and item counts all leave them out.
