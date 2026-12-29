---
'@mastra/pg': patch
'@mastra/mysql': patch
---

Fixed Knowledge property search failing when a page's properties hold a NUL character (PostgreSQL) or half of a surrogate pair (PostgreSQL and MySQL). One such page made filtered searches and listings that reached it fail. On PostgreSQL, saving pages under it in a batch failed too.
