---
'@mastra/pg': patch
---

With `pipeline: true`, the memory writes a durable agent run makes in a transaction now take fewer database round trips. Saving messages, saving a thread during a durable run, updating thread metadata, and starting, claiming and closing an agent's queued signals each run their transaction in two round trips where they took four to six. Nothing changes without the option.
