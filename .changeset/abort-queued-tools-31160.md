---
'@mastra/core': patch
---

Fixed agents running queued tool calls after a run was aborted. Once the abort signal fires, tools that have not started yet no longer run, ask for approval or start background tasks; they return the tool abort notice instead. Background tools the agent was waiting on now also return the abort notice when the run is aborted, instead of an empty result. Fixes [#31160](https://github.com/mastra-ai/mastra/issues/31160).
