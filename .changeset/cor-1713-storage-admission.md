---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added the storage support that lets durable agents answer one message at a time per thread when several servers share a database. PostgreSQL, LibSQL and in-memory storage have it.

If you maintain a custom memory store, implement the optional `tryAdmitSignalRun()` method to support it too. The store must already keep pending signals and support run fencing. Stores without the method keep working as before.

```typescript
import { MemoryStorage } from '@mastra/core/storage';
import type { TryAdmitSignalRunArgs, TryAdmitSignalRunResult } from '@mastra/core/storage';

class MyMemoryStorage extends MemoryStorage {
  // ...your existing methods

  async tryAdmitSignalRun(args: TryAdmitSignalRunArgs): Promise<TryAdmitSignalRunResult> {
    // Your own transaction: gives the thread to this run if it is free, and returns the run that has it.
    const holder = await this.takeThread(args.threadId, args.fence.runId);
    return holder === args.fence.runId ? { acquired: true } : { acquired: false, holder };
  }
}
```
