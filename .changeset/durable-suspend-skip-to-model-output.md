---
'@mastra/core': patch
---

Fixed durable and evented agents calling a tool's `toModelOutput` with `undefined` when the tool suspends, for example while waiting for approval. The mapper now runs only after the tool returns a result on resume, so mappers that read fields from their input no longer throw and traces no longer show a failed output mapping. Fixes [#32315](https://github.com/mastra-ai/mastra/issues/32315).
