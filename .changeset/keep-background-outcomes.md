---
'@mastra/memory': patch
---

Keep a stored background tool result or failure when resuming an approval saves an older copy of the same message. Later turns no longer see that task as still running because of the stale save.
