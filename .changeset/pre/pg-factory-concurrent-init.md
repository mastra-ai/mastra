---
'@mastra/pg': patch
---

Fixed Factory startup on an empty PostgreSQL database leaving a domain unavailable with a `23505` error when two domains, or two processes, created the same table at the same time.
