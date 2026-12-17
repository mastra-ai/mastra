---
'@mastra/core': patch
---

Fixed AgentController thread token usage on durable agents missing steps that ran in another process. Usage and generated thread titles are now recorded through run hooks, so each step counts once, on whichever process runs it.
