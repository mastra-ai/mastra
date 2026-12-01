---
'@mastra/core': patch
---

Fixed chats showing an old answer again at the bottom after reload. When a run paused on a tool such as `ask_user` and was resumed on the same server, the paused half stayed registered after the run finished, so every new thread subscriber was streamed that half again.
