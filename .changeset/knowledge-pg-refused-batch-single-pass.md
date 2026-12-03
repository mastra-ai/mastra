---
'@mastra/pg': patch
---

A PostgreSQL bulk sequence item write that is refused now checks the mutations before the refusal in one planning pass, instead of replanning a growing prefix for every item that might hold a NUL. A refused 41-item batch drops from 863 to at most 43 statements under the sequence lock. The first refusal in input order still wins, and nothing is written.
