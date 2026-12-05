---
'@mastra/core': patch
---

A call-level `observationalMemory` opt-in no longer counts as active when the Memory instance does not run observational memory. Durable agents save the messages and generate the thread title like any other run, `savePerStep` keeps saving after each step, and `agent.network()` runs instead of throwing `AGENT_NETWORK_OBSERVATIONAL_MEMORY_UNSUPPORTED`.
