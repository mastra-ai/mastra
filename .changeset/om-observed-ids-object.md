---
'@mastra/memory': patch
'@mastra/libsql': patch
---

Fixed "object is not iterable" in Observational Memory after a reflection on older databases, where the observed message IDs column could hold `{}` instead of a list.
