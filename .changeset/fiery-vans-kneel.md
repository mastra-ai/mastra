---
'@mastra/memory': patch
---

Saving messages with Observational Memory makes fewer database round trips on threads that have no branches. Each agent step now checks the thread, its branches and the stored messages in one batch instead of six separate reads, and reads the thread once instead of twice when building the memory context. Saving to a thread that has branches still checks every branch point as before.
