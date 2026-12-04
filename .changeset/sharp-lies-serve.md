---
'@mastra/core': patch
---

Fixed workflow runs mutating the caller’s initial state when input validation is disabled or no workflow state schema is configured. Plain objects and arrays are copied per run; other values are still passed by reference.
