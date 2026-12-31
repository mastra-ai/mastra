---
"@mastra/pg": patch
---

Reduced repeated text matching when ranking single-word Knowledge searches.
Plain alphanumeric search patterns now use a literal substring match when no Unicode alternatives are needed.
