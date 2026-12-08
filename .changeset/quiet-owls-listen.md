---
'@mastra/server': patch
---

Fixed agent controller session routes returning 500 when the controller's memory is a dynamic factory that needs the signed-in user. Session routes such as reading session state and permissions now pass the caller's request context to the memory factory.
