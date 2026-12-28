---
'@mastra/core': patch
---

Fixed agent controller sessions so that a client joining while the agent writes a tool call gets the arguments written so far. Before, reloading the page mid-edit showed nothing of that edit until it ended.
