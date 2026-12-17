---
'@mastra/core': patch
---

Fixed sessions switching to the mode's built-in model when opening a thread that has no saved model. The session now keeps the default model the host configured (for example a project's default), so it no longer drops to a different model after a reload or on another server.
