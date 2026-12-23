---
'@mastra/core': patch
---

Improved how quickly large Knowledge graphs open. `readKnowledgePageGraph` now stops reading once the graph reaches `maxPages`, instead of listing and counting every page in a level first. The graph it returns is the same.
