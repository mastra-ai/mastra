---
'@mastra/core': patch
---

A call-level `observationalMemory` opt-in no longer counts as active when the Memory instance does not run observational memory. Durable agents save the messages and generate the thread title like any other run, `savePerStep` keeps saving after each step, and `agent.network()` runs instead of throwing `AGENT_NETWORK_OBSERVATIONAL_MEMORY_UNSUPPORTED`. This needs the matching `@mastra/memory` update. With an older `@mastra/memory`, a call-level opt-in still counts as active, so durable agents save only the user message and skip the title, `savePerStep` stays off, and `agent.network()` still throws.
