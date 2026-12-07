---
'@mastra/pg': patch
---

Knowledge search on PostgreSQL now finds page names written with a non-ASCII capital letter, and words written with the Kelvin sign. Searching for "área" or "возврат" used to miss a page named "Área" or "Возврат", because page names use the "C" collation, which lowercases only ASCII letters. Each search word now matches any capital that lowercases to its letters, so PostgreSQL finds the same pages and notes as the in-memory store. Search also got faster: about 100 ms per word on 40 MB of page text, down from about 250 ms. Search words also use iterative pattern building, so long query words no longer exhaust the JavaScript call stack. Queries with more than three dotted-İ pairs retain all literal and mixed-case matches. One difference remains: a Greek "Σ" matches both "σ" and "ς" anywhere in a word, so a few extra Greek results can appear.
