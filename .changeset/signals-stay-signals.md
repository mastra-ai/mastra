---
'@mastra/platform': patch
---

Signals read back from hosted Platform Memory keep their `signal` role, `type` and `metadata`, so a reloaded thread renders them the same way they streamed instead of as user messages.
