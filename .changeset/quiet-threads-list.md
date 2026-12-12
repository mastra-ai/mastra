---
'@mastra/core': patch
'@mastra/memory': patch
'@mastra/server': patch
---

Fixed `GET /api/memory/threads` reading every listed thread back from storage. Since thread branching, the route checked branch ancestry for each thread one at a time, so a page of N threads cost about 2 + 2×N storage reads and slowed down under load. Ordinary threads, which have no branch ancestors, now skip that lookup; branched threads are still checked as before.
