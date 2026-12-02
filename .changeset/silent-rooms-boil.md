---
'@mastra/libsql': patch
---

Improved trace list speed when filtering by thread. Listing one thread's traces now reads only that thread's traces instead of every stored trace, which cuts reads on large Turso databases. The new index is added once on startup for existing databases.
