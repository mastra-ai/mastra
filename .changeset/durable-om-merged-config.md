---
'@mastra/core': patch
---

Agents now ignore a per-call `observationalMemory` opt-in when the `Memory` instance does not run observational memory (requires the matching `@mastra/memory` release):

- Durable agents flush the turn through the normal finalize step. A failing output processor is logged instead of failing the completed turn, and thread-title permission is checked before finalize completes, as for any other run.
- `savePerStep` keeps saving after each step.
- `agent.network()` runs instead of throwing `AGENT_NETWORK_OBSERVATIONAL_MEMORY_UNSUPPORTED`.
