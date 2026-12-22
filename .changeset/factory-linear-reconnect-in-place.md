---
'@mastra/factory': patch
---

Fixed **Reconnect** for Linear adding another connection each time. It now reauthorizes the expired connection. Workspaces that were moved from the platform's earlier Linear integration still get a new connection, because theirs can't be reauthorized.

Expired duplicates of a connected Linear workspace also no longer fail issue syncs with "Linear connection(s) need a fresh connect" after a restart.
