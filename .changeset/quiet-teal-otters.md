---
'@mastra/memory': patch
'@mastra/core': patch
---

Agents now throw a clear error when observational memory is enabled on a storage adapter that doesn't support it (for example Cloudflare D1). Previously the agent ran without saving or recalling any messages and logged nothing. The error (`MASTRA_STORAGE_OBSERVATIONAL_MEMORY_NOT_SUPPORTED`) is thrown before the model runs and names the adapter.

An observational-memory processor you pass to the agent, directly or as a step in a processor workflow, uses its own storage, so it keeps working when that storage supports observational memory.

To fix the error, switch to a storage adapter that supports observational memory, or turn observational memory off. If you also pass an observational-memory processor backed by the unsupported adapter, remove it:

```ts
// Before
const memory = new Memory({ storage: d1Store, options: { observationalMemory: true } });
const agent = new Agent({ memory, inputProcessors: [omProcessor], outputProcessors: [omProcessor] /* ... */ });

// After
const memory = new Memory({ storage: d1Store, options: { observationalMemory: false } });
const agent = new Agent({ memory /* ... */ });
```
