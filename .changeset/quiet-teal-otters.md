---
'@mastra/memory': patch
'@mastra/core': patch
---

Agents now fail with a clear error when observational memory is enabled on a storage adapter that doesn't support it (for example Cloudflare D1). Previously the agent ran without saving or recalling any messages and logged nothing.

The call fails before the model runs. `generate()` throws an `AGENT_GENERATE_FAILED` error and `stream()` throws an `AGENT_STREAM_FAILED` error; the `cause` of either has `cause.code` set to `MASTRA_STORAGE_OBSERVATIONAL_MEMORY_NOT_SUPPORTED` and a message that names the adapter. `memory.getInputProcessors()` and `memory.getOutputProcessors()` throw the same error, so an observational-memory processor can't be built on these adapters.

`memory.omEngine` still resolves to `null` on these adapters, so `memory.getContext()` and `memory.cloneThread()` skip observations instead of failing.

An observational-memory processor you pass to the agent, directly or as a step in a processor workflow, replaces the config one in the phase you add it to and uses its own storage. Add it to both `inputProcessors` and `outputProcessors`: if only one phase has it, the other phase uses the Memory's storage and the call fails.

To fix the error, switch to a storage adapter that supports observational memory, or turn observational memory off and remove any observational-memory processor backed by that adapter:

```ts
// Before: fails on D1
const memory = new Memory({ storage: d1Store, options: { observationalMemory: true } });
const agent = new Agent({ memory /* ... */ });

// After
const memory = new Memory({ storage: d1Store, options: { observationalMemory: false } });
const agent = new Agent({ memory /* ... */ });
```
