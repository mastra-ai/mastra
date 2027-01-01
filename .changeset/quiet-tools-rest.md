---
"@mastra/memory": patch
---

Reduced the time Observational Memory waits for storage between tool calls. When a step does not need to observe, Memory now reads the thread and writes the pending token count while it saves messages.
