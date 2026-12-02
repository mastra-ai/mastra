---
'@mastra/react': patch
---

`useTotalTokensKpiMetrics` no longer reports a change when the two ranges can't be compared: when the current range has no tokens, or when input or output tokens appear in the current range but not in the previous one.
