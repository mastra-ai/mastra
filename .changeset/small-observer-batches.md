---
'@mastra/memory': patch
---

When the Observer model rejects a request because its input exceeds the context window, Observational Memory now processes smaller pieces in order and saves one combined result. This lets chats continue after a large paste or a backlog of messages.
