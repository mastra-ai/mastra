---
'@mastra/core': patch
---

Added an optional memory storage method that lets a store admit one run at a time per thread, and an optional run fence on pending signal claims and closes. Stores that do not implement them behave as before.
