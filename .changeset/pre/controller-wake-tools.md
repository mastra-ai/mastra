---
'@mastra/core': patch
---

Fixed `AgentController` threads losing the controller's tools when a background task finished. The turn that reports the task now has the same built-in tools, mode instructions and approval rules as any other turn on the thread, so the agent can delegate again or ask a question. Fixes #32997.
