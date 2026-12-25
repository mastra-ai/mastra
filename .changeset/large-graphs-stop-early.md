---
'@mastra/core': patch
---

Reduced the reads needed to open a large Knowledge graph. `readKnowledgePageGraph` now stops once the graph reaches `maxPages`, instead of listing and counting every page in a level first. The graph it returns is the same.
