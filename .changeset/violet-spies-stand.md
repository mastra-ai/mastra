---
'@mastra/core': patch
---

Fixed Factory sessions starting on the Build mode default model instead of the user's chosen default model. Reading a thread's first user message no longer requires a signed-in request, so code that runs when a session is created can check it.
