---
'@mastra/inngest': patch
---

Durable agents on Inngest now save the same structured output object to memory that the answering step returned, including a step schema from `prepareStep` and the `null` handling of the model that answered.
