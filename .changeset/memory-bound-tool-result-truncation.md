---
'@mastra/memory': patch
---

Prevented multi-megabyte tool results from stalling Observational Memory. Oversized results are scanned once, and only a bounded prefix is tokenized. Smaller results still use exact token counts. For oversized results, the dropped-token count is approximate, and results that start with a long run of whitespace may retain less text than the budget allows.
