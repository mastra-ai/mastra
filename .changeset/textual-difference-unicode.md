---
'@mastra/evals': patch
---

Fixed textual difference scorer comparing UTF-16 code units instead of Unicode code points for astral characters such as emoji and CJK extension characters.
