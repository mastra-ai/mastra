---
'@mastra/core': patch
---

Agents now ignore a per-call `observationalMemory` opt-in when the `Memory` instance does not run observational memory (requires the matching `@mastra/memory` release):

- Durable agents save the turn through the normal finalize step. A failing output processor is logged instead of failing the completed turn, and a denied thread-title permission fails the run the same way a denied message save does.
- `savePerStep` keeps saving after each step.
- `agent.network()` runs instead of throwing `AGENT_NETWORK_OBSERVATIONAL_MEMORY_UNSUPPORTED`.
