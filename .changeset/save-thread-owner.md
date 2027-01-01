---
'@mastra/libsql': patch
'@mastra/turso': patch
'@mastra/spanner': patch
'@mastra/oracledb': patch
---

Fixed `saveThread` changing a thread's owner. It now throws when the thread belongs to another resource; use `updateThreadResourceId` to move a thread. Upgrade `@mastra/memory` together with this package.
