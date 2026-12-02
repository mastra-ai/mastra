---
'@mastra/memory': patch
---

Fixed Observational Memory async buffering moving its token boundary backward after a buffered chunk. The boundary now stays at the cumulative pending token count, so the Observer is no longer called again for token ranges it already buffered.
