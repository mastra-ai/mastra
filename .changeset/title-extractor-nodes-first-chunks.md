---
'@mastra/rag': patch
---

Honor `nodes` during title metadata extraction by generating candidates from only the first configured chunks of each document while applying the combined title to every eligible chunk.

Fixes #31961.
