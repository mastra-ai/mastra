---
'@mastra/pg': patch
---

Improved trace list speed on Postgres when filtering by thread. Listing one thread's traces now reads only that thread's traces instead of every stored trace. The new index is added once on startup for existing databases.
