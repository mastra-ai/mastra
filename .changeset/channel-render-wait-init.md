---
'@mastra/core': patch
---

Agents woken by a signal or schedule on a Slack thread now get `reply_in_thread`. Before, a run that started right after its agent was registered could look up its chat thread before channels finished initializing, find nothing, and run without the reply tool.
