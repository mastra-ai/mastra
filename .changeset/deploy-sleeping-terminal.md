---
'mastra': patch
---

Fixed `mastra deploy` polling until timeout when a deploy reached `sleeping`, `crashed` or `cancelled`. A `sleeping` deploy (a serverless environment scaled to zero) now counts as a successful deploy, and `crashed` or `cancelled` end the command with a failure.
