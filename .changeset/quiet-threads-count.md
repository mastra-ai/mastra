---
'mastracode': patch
---

Fixed thread token usage in Mastra Code missing steps when a durable run continues in another process. Each step's usage now counts once, on whichever process runs it.
