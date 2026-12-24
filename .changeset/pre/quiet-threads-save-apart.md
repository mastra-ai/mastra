---
'@mastra/memory': patch
---

Fixed Observational Memory letting one thread's slow save hold up another thread's request when one ID was the other plus `:buffering-flag`, such as `alpha` and `alpha:buffering-flag`. If the waiting request was aborted, its pending token count could also go unsaved. Resource IDs had the same problem.
