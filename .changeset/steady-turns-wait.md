---
'@mastra/core': patch
---

Added an internal admission path for durable and evented agents to wait for a conversation's current turn before reading history (#30069). It remains disabled by default.
