---
'@mastra/react': patch
---

`useChat` reopens a thread subscription that the server or network closed, so signals and replies that arrive while the agent is idle show up without a page reload.
