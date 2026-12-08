---
'@mastra/core': patch
---

A durable agent run on an agent controller worker keeps the controller's tools (such as `task_write` and `ask_user`) when a resume moves it to a new run segment. Before, those tools went missing on that worker and the next call failed with "tool not found".
