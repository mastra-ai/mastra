---
'@mastra/memory': patch
'@mastra/core': patch
---

Agents now fail with a clear error when observational memory is enabled on a storage adapter that doesn't support it (for example Cloudflare D1). Previously the agent ran without saving or recalling any messages and logged nothing.

The call fails before the model runs. `generate()` throws a `PROCESSOR_WORKFLOW_FAILED` error whose `cause` has the id `MASTRA_STORAGE_OBSERVATIONAL_MEMORY_NOT_SUPPORTED` and names the adapter. `stream()` doesn't throw; it emits an `error` chunk with the same error, also available on `stream.error`.

`memory.omEngine` still resolves to `null` on these adapters, so `memory.getContext()` and `memory.cloneThread()` skip observations instead of failing.

An observational-memory processor you pass to the agent, directly or as a step in a processor workflow, uses its own storage, so it keeps working when that storage supports observational memory.

To fix the error, switch to a storage adapter that supports observational memory, or turn observational memory off and remove any observational-memory processor backed by that adapter:

```ts
// Before
const memory = new Memory({ storage: d1Store, options: { observationalMemory: true } });
const agent = new Agent({ memory, inputProcessors: [omProcessor], outputProcessors: [omProcessor] /* ... */ });

// After
const memory = new Memory({ storage: d1Store, options: { observationalMemory: false } });
const agent = new Agent({ memory /* ... */ });
```
