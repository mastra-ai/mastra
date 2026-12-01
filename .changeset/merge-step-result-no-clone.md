---
'@mastra/core': patch
'@mastra/convex': patch
---

Stopped deep-copying a run's whole step context through JSON on every storage v1 step result write. The Postgres and LibSQL stores discarded that copy, and the in-memory store already copies what it returns. The in-memory store now returns step outputs with their runtime types (such as `Date`), like Postgres and LibSQL do.
