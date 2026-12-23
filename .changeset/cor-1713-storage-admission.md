---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added an optional memory storage method, `tryAdmitSignalRun`, that lets only one run at a time have a thread, on every server that shares the database. The PostgreSQL, LibSQL and in-memory stores implement it. Other storage adapters keep working as before.

```typescript
const memory = await storage.getStore('memory')
const result = await memory?.tryAdmitSignalRun?.({ threadId, resourceId, fence })

if (result && !result.acquired) {
  console.log(`Run ${result.holder} has the thread`)
}
```
