---
'@mastra/memory': patch
---

Prevented multi-megabyte tool results from stalling Observational Memory. Oversized results are scanned once, and only a prefix bounded by non-whitespace content is tokenized. Smaller results still use exact token counts. For oversized results, the dropped-token count is approximate. Whitespace padding never hides the text after it and is tokenized once, not once per search step. Large results that fit the budget are returned unchanged.
