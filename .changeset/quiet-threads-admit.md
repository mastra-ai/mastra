---
'@mastra/core': minor
---

Added experimental thread admission to the memory storage API. Storage adapters that set `supportsThreadAdmission` record which agent execution owns a thread with `transitionThreadExecution`, report it with `getThreadExecution`, and can limit `claimPendingSignals` to the current execution. Nothing uses it yet, so agent behavior is unchanged. The in-memory store supports it.
