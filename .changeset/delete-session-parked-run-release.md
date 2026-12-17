---
'@mastra/core': patch
---

Fixed a memory leak when deleting an `AgentController` session whose durable agent run was waiting on a tool suspension, such as a question to the user. The deleted session, its tools, workspace, and request context stayed in memory for the life of the process. Fixes #30743.
