---
'mastracode': patch
---

Fixed thread token usage in Mastra Code missing steps when a durable run continues in another process. The process that runs a step now adds its usage to the thread's total, and a step delivered again isn't counted twice.
