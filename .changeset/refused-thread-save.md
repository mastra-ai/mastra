---
'@mastra/memory': patch
---

Fixed `saveThread` and `createThread` deleting a thread that another process had just stored under the same id for another resource. The call is still refused, and the stored thread and its messages are now left alone.
