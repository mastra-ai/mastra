---
'@mastra/core': patch
---

Renamed `RunRegistryEntry.eventedExecution` to `sharedExecution`. The flag marks a durable run that workers in another process may execute, whichever engine dispatched it.

```ts
// Before
const shared = getRunRegistryEntry(runId, mastra)?.eventedExecution;

// After
const shared = getRunRegistryEntry(runId, mastra)?.sharedExecution;
```
